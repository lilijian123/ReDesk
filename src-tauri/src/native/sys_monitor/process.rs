use super::history::{History, Sample};
use super::process_query::Snapshot;
use super::replay::{Counter, Growth, Replay};
use procfs::{
    process::{all_processes, Process, Stat},
    Current, Meminfo,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File},
    io::{self, BufRead, BufReader, Read},
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    path::Path,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

type Batch = Result<(Value, Vec<Sample>), String>;

struct Publication {
    snapshot: Result<Arc<Snapshot>, String>,
    history: History,
}

impl Publication {
    fn publish(&mut self, batch: Batch) {
        self.snapshot = batch.map(|(meta, samples)| Arc::new(self.history.update(meta, samples)));
    }
}

pub(super) struct ProcessMonitor {
    ticks: f64,
    page_size: u64,
    latest: Option<Arc<Mutex<Publication>>>,
    replay: Arc<Mutex<Replay>>,
}

impl Default for ProcessMonitor {
    fn default() -> Self {
        Self {
            ticks: procfs::ticks_per_second() as f64,
            page_size: procfs::page_size(),
            latest: None,
            replay: Arc::new(Mutex::new(Replay::default())),
        }
    }
}

const CHANGED: &str = "进程已退出或 PID 已被复用，请重新选择";

pub(super) fn handle(
    action: &str,
    payload: Value,
    state: &mut ProcessMonitor,
) -> Result<Value, String> {
    if action == "replay" {
        return Ok(state.replay.lock().unwrap().payload());
    }
    if action == "replay_growth" {
        let marker: Growth = serde_json::from_value(payload).map_err(|_| "无效的目录事件")?;
        state.replay.lock().unwrap().growth(marker);
        return Ok(Value::Null);
    }
    if action == "rows" {
        return state.snapshot()?.query(&payload);
    }
    if matches!(action, "lookup" | "active") {
        let publication = state.latest.as_ref().ok_or("尚无进程样本")?.lock().unwrap();
        let snapshot = publication.snapshot.as_ref().map_err(Clone::clone)?;
        return if action == "active" {
            snapshot.active(&payload)
        } else {
            snapshot.lookup(&payload["key"], &publication.history)
        };
    }
    let epoch = payload["epoch"]
        .as_f64()
        .filter(|value| value.is_finite() && *value > 0.0)
        .ok_or("无效的启动时间原点")?;
    if action == "sample" {
        return state.latest_sample(epoch, &payload);
    }

    let [pid, created] = payload["key"]
        .as_array()
        .map(Vec::as_slice)
        .ok_or("无效的进程身份")?
    else {
        return Err("无效的进程身份".into());
    };
    let pid = pid
        .as_i64()
        .and_then(|value| i32::try_from(value).ok())
        .filter(|value| *value > 0)
        .ok_or("无效的PID")?;
    let created = created
        .as_f64()
        .filter(|value| value.is_finite() && *value > 0.0)
        .ok_or("无效的进程身份")?;
    if action == "stop" {
        let owner = payload["owner"]
            .as_i64()
            .and_then(|value| i32::try_from(value).ok())
            .filter(|value| *value == unsafe { libc::getppid() })
            .ok_or("无法确认本应用进程身份")?;
        let force = payload["force"].as_bool().ok_or("无效的结束方式")?;
        let descendants = payload["descendants"].as_bool().ok_or("无效的进程范围")?;
        return state.stop(pid, created, epoch, owner, force, descendants);
    }

    let (process, stat) = state.identity(pid, created, epoch)?;
    match action {
        "identity" => Ok(Value::Null),
        "basic" | "deep" => {
            let result = if action == "basic" {
                state.basic(&process, &stat, created, epoch)
            } else {
                state.deep(&process)
            };
            // The open proc directory belongs to the original process even if
            // its PID is returned to the kernel during the detailed reads.
            process.stat().map_err(|_| CHANGED)?;
            Ok(result)
        }
        _ => Err("无效的进程监视操作".into()),
    }
}

impl ProcessMonitor {
    pub(super) fn snapshot(&self) -> Result<Arc<Snapshot>, String> {
        self.latest
            .as_ref()
            .ok_or("尚无进程样本")?
            .lock()
            .unwrap()
            .snapshot
            .clone()
    }

    fn latest_sample(&mut self, epoch: f64, payload: &Value) -> Result<Value, String> {
        let latest = self.latest.get_or_insert_with(|| {
            let sampler = Self {
                replay: self.replay.clone(),
                ..Self::default()
            };
            let mut first = Publication {
                snapshot: Err("尚无进程样本".into()),
                history: History::default(),
            };
            first.publish(sampler.sample(epoch));
            let latest = Arc::new(Mutex::new(first));
            let output = Arc::downgrade(&latest);
            thread::spawn(move || {
                let interval = Duration::from_secs(1);
                let mut next = Instant::now() + interval;
                loop {
                    thread::sleep(next.saturating_duration_since(Instant::now()));
                    let Some(output) = output.upgrade() else {
                        break;
                    };
                    let snapshot = sampler.sample(epoch);
                    output.lock().unwrap().publish(snapshot);
                    next += interval;
                    if next < Instant::now() {
                        next = Instant::now() + interval;
                    }
                }
            });
            latest
        });
        let publication = latest.lock().unwrap();
        publication
            .snapshot
            .as_ref()
            .map_err(Clone::clone)?
            .summary(payload, &publication.history)
    }

    fn created(&self, stat: &Stat, epoch: f64) -> f64 {
        epoch + stat.starttime as f64 / self.ticks
    }

    fn identity(&self, pid: i32, created: f64, epoch: f64) -> Result<(Process, Stat), String> {
        let process = Process::new(pid).map_err(|_| CHANGED)?;
        let stat = process.stat().map_err(|_| CHANGED)?;
        if self.created(&stat, epoch) != created {
            return Err(CHANGED.into());
        }
        Ok((process, stat))
    }

    fn sample(&self, epoch: f64) -> Batch {
        let memory = Meminfo::current().map_err(|error| error.to_string())?;
        let total = memory.mem_total;
        let available = memory.mem_available.unwrap_or(memory.mem_free).min(total);
        let percent = if total == 0 {
            0.0
        } else {
            ((total - available) as f64 / total as f64 * 1000.0).round() / 10.0
        };
        let now = monotonic();
        let mut counters: Option<Vec<Counter>> = self
            .replay
            .lock()
            .unwrap()
            .needs_counters(now)
            .then(Vec::new);
        let mut scanned_for_io = 0;
        let mut samples = Vec::new();
        let mut unreadable = 0;
        for process in all_processes().map_err(|error| error.to_string())? {
            let Ok((process, stat)) =
                process.and_then(|process| process.stat().map(|stat| (process, stat)))
            else {
                unreadable += 1;
                continue;
            };
            let rss = process
                .statm()
                .ok()
                .map(|memory| memory.resident * self.page_size);
            unreadable += usize::from(rss.is_none());
            let name =
                process_name(&process, &stat).unwrap_or_else(|| format!("进程 {}", stat.pid));
            let created = self.created(&stat, epoch);
            if let Some(values) = counters.as_mut() {
                if scanned_for_io < 2048 {
                    scanned_for_io += 1;
                    if let Ok(io) = process.io() {
                        values.push((
                            stat.pid,
                            stat.starttime,
                            created,
                            name.clone(),
                            io.write_bytes,
                        ));
                    }
                }
            }
            samples.push(Sample {
                pid: stat.pid,
                created,
                name,
                rss,
                parent_pid: stat.ppid,
            });
        }
        let memory_psi = pressure("/proc/pressure/memory");
        let io_psi = pressure("/proc/pressure/io");
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs_f64();
        let some =
            |sample: &Option<Value>| sample.as_ref().and_then(|value| value["some"].as_f64());
        self.replay.lock().unwrap().tick(
            now,
            timestamp,
            some(&memory_psi),
            some(&io_psi),
            counters,
        );
        Ok((
            json!({"total": total, "available": available, "percent": percent,
                "unreadable": unreadable,
                "pressure": {"memory": memory_psi, "io": io_psi, "swap": swap(), "zram": zram()},
                "timestamp": timestamp, "sample_at": now,
            }),
            samples,
        ))
    }

    fn basic(&self, process: &Process, stat: &Stat, created: f64, epoch: f64) -> Value {
        let root = Path::new("/proc").join(stat.pid.to_string());
        let user = stat.utime as f64 / self.ticks;
        let system = stat.stime as f64 / self.ticks;
        let rss = process
            .statm()
            .ok()
            .map(|memory| memory.resident * self.page_size);
        let resources = process.fd_count().ok();
        let ctx = process.status().ok();
        let io = process.io().ok();
        let counter_at = monotonic();
        let status = match stat.state {
            'R' => "running",
            'S' => "sleeping",
            'D' => "disk-sleep",
            'T' => "stopped",
            't' => "tracing-stop",
            'Z' => "zombie",
            'X' | 'x' => "dead",
            'K' => "wake-kill",
            'W' => "waking",
            'P' => "parked",
            'I' => "idle",
            _ => "?",
        };
        let parent_name = Process::new(stat.ppid)
            .and_then(|parent| parent.stat().map(|stat| (parent, stat)))
            .ok()
            .filter(|(_, parent)| self.created(parent, epoch) <= created)
            .and_then(|(parent, stat)| process_name(&parent, &stat));
        let mut detail_errors = Vec::new();
        let path = match process.exe() {
            Ok(path) => Some(path.to_string_lossy().into_owned()),
            Err(procfs::ProcError::NotFound(_)) => Some(String::new()),
            Err(_) => {
                detail_errors.push("路径：AccessDenied");
                None
            }
        };
        let private = match rollup(&root.join("smaps_rollup")) {
            Ok(values) => private_bytes(&values),
            Err(error) => {
                if error.kind() == io::ErrorKind::PermissionDenied {
                    detail_errors.push("私有驻留（USS）：AccessDenied");
                }
                None
            }
        };
        if resources.is_none() {
            detail_errors.push("线程 / 文件描述符：AccessDenied");
        }
        if rss.is_none() {
            detail_errors.push("内存：AccessDenied");
        }
        let mut errors = Vec::new();
        for (present, label) in [
            (rss.is_some(), "RSS"),
            (io.is_some(), "I/O"),
            (ctx.is_some(), "上下文切换"),
            (resources.is_some(), "FD/句柄数"),
        ] {
            if !present {
                errors.push(format!("{label}：无法读取"));
            }
        }
        json!({
            "details": {"name": process_name(process, stat).unwrap_or_else(|| format!("PID {}", stat.pid)),
                "path": path, "parent_pid": stat.ppid,
                "parent_name": parent_name, "status": status, "threads": stat.num_threads,
                "handles": resources, "rss": rss, "private": private, "cpu_time": user + system,
                "started_at": procfs::boot_time_secs().ok().map(|boot| self.created(stat, boot as f64)),
                "errors": detail_errors},
            "metrics": {"rss": rss, "user_seconds": user, "system_seconds": system,
                "threads": stat.num_threads, "resources": resources,
                "read_bytes": io.as_ref().map(|io| io.read_bytes),
                "write_bytes": io.as_ref().map(|io| io.write_bytes),
                "read_count": io.as_ref().map(|io| io.syscr), "write_count": io.as_ref().map(|io| io.syscw),
                "read_chars": io.as_ref().map(|io| io.rchar), "write_chars": io.as_ref().map(|io| io.wchar),
                "ctx_voluntary": ctx.as_ref().and_then(|ctx| ctx.voluntary_ctxt_switches),
                "ctx_involuntary": ctx.as_ref().and_then(|ctx| ctx.nonvoluntary_ctxt_switches)},
            "status": status, "errors": errors, "counter_at": counter_at,
        })
    }

    fn deep(&self, process: &Process) -> Value {
        let deep_at = monotonic();
        let root = Path::new("/proc").join(process.pid.to_string());
        let mut errors = Vec::new();
        let values = rollup(&root.join("smaps_rollup")).unwrap_or_else(|error| {
            errors.push(format!("内存摘要（smaps_rollup）：{}", error_name(&error)));
            HashMap::new()
        });
        let mappings = mappings(&root.join("smaps"), &mut errors);
        let mut threads = Vec::new();
        match process.tasks() {
            Ok(tasks) => {
                for (index, task) in tasks.enumerate() {
                    if index == 4096 {
                        errors.push("线程快照仅保留前4096项".into());
                        break;
                    }
                    if let Ok(stat) = task.and_then(|task| task.stat()) {
                        threads.push(json!({"tid": stat.pid, "birth_id": stat.starttime,
                        "user_seconds": stat.utime as f64 / self.ticks,
                        "system_seconds": stat.stime as f64 / self.ticks}));
                    }
                }
            }
            Err(_) => errors.push("线程快照：无法读取".into()),
        }
        let thread_at = monotonic();
        let files = open_files(&root, &mut errors);
        json!({"metrics": {"uss": private_bytes(&values), "pss": values.get("Pss"),
                           "anonymous": values.get("Anonymous"), "file_pss": values.get("Pss_File"),
                           "shared_pss": values.get("Pss_Shmem"), "swap": values.get("Swap")},
            "mappings": mappings, "threads": threads, "open_files": files, "errors": errors,
            "deep_at": deep_at, "thread_at": thread_at
        })
    }

    fn stop(
        &self,
        pid: i32,
        created: f64,
        epoch: f64,
        owner: i32,
        force: bool,
        descendants: bool,
    ) -> Result<Value, String> {
        if matches!(pid, 1) || pid == owner || pid == std::process::id() as i32 {
            return Err("不允许通过此操作结束系统初始化进程或本应用自身".into());
        }
        let descriptor = pidfd(pid)
            .map_err(|error| stop_error(error, "无法取得安全的 pidfd 进程句柄；未发送信号"))?;
        if poll(&descriptor, 0).map_err(|error| error.to_string())? {
            return Err("进程已经退出，请刷新列表".into());
        }
        self.identity(pid, created, epoch)?;
        if poll(&descriptor, 0).map_err(|error| error.to_string())? {
            return Err("进程已经退出，请刷新列表".into());
        }
        let signal = if force { libc::SIGKILL } else { libc::SIGTERM };
        let key = json!([pid, created]);
        if !descendants {
            let exited = signal_and_wait(&descriptor, signal)
                .map_err(|error| stop_error(error, "无法发送安全的 pidfd 结束信号"))?;
            let message = if exited {
                "进程已结束"
            } else if force {
                "已发送强制结束请求，进程尚未退出"
            } else {
                "已发送普通结束请求，进程尚未退出"
            };
            return Ok(json!({"key": key, "exited": exited, "message": message}));
        }
        let mut children: HashMap<i32, Vec<(i32, f64)>> = HashMap::new();
        for process in all_processes().map_err(|error| error.to_string())? {
            if let Ok(stat) = process.and_then(|process| process.stat()) {
                children
                    .entry(stat.ppid)
                    .or_default()
                    .push((stat.pid, self.created(&stat, epoch)));
            }
        }
        if poll(&descriptor, 0).map_err(|error| error.to_string())? {
            return Err("进程已经退出，请刷新列表".into());
        }
        let mut targets = vec![(pid, created)];
        let mut index = 0;
        while index < targets.len() {
            let (parent, parent_created) = targets[index];
            if let Some(rows) = children.remove(&parent) {
                targets.extend(
                    rows.into_iter()
                        .filter(|&(_, start)| start >= parent_created),
                );
            }
            index += 1;
        }
        if targets
            .iter()
            .any(|&(target, _)| target == owner || target == std::process::id() as i32)
        {
            return Err("所选进程树包含本应用，已取消结束请求".into());
        }
        let (mut gone, mut pending, mut failed) = (0, 0, 0);
        let mut errors = Vec::new();
        let count = targets.len();
        for (target, start) in targets.into_iter().rev() {
            let checked = if target == pid {
                signal_and_wait(&descriptor, signal)
            } else {
                pidfd(target).and_then(|fd| {
                    if poll(&fd, 0)? || self.identity(target, start, epoch).is_err() {
                        return Err(io::Error::from_raw_os_error(libc::ESRCH));
                    }
                    signal_and_wait(&fd, signal)
                })
            };
            match checked {
                Ok(true) => gone += 1,
                Ok(false) => pending += 1,
                Err(error) if error.raw_os_error() == Some(libc::ESRCH) => gone += 1,
                Err(error) => {
                    failed += 1;
                    if errors.len() < 3 {
                        errors.push(format!(
                            "PID {target}：{}",
                            stop_error(error, "无法发送安全的 pidfd 结束信号")
                        ));
                    }
                }
            }
        }
        let mut message = format!(
            "进程树共 {count} 个，已退出 {gone} 个，等待退出 {pending} 个，失败 {failed} 个"
        );
        if !errors.is_empty() {
            message += &format!("。{}", errors.join("；"));
        }
        Ok(json!({"key": key, "exited": pending == 0 && failed == 0, "message": message}))
    }
}

fn process_name(process: &Process, stat: &Stat) -> Option<String> {
    if stat.comm.len() >= 15 {
        if let Some(name) = process
            .cmdline()
            .ok()
            .and_then(|args| args.into_iter().next())
            .and_then(|arg| {
                Path::new(&arg)
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
            })
            .filter(|name| name.starts_with(&stat.comm))
        {
            return Some(name);
        }
    }
    (!stat.comm.is_empty()).then(|| stat.comm.clone())
}

fn monotonic() -> f64 {
    let mut value = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // Python uses CLOCK_MONOTONIC for the existing sample and history clocks.
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut value) };
    value.tv_sec as f64 + value.tv_nsec as f64 / 1_000_000_000.0
}

fn pressure(path: &str) -> Option<Value> {
    let sample = super::pressure::read_psi(path)?;
    Some(json!({"some": sample.some.avg10, "full": sample.full.avg10}))
}

fn swap() -> Option<Value> {
    let contents = fs::read_to_string("/proc/swaps").ok()?;
    let (mut total, mut used) = (0, 0);
    for line in contents.lines().skip(1) {
        let mut fields = line.split_whitespace().rev();
        fields.next()?;
        used += fields.next()?.parse::<u64>().ok()?;
        total += fields.next()?.parse::<u64>().ok()?;
    }
    Some(json!({"total_bytes": total * 1024, "used_bytes": used * 1024}))
}

fn zram() -> Option<Value> {
    let (mut count, mut capacity, mut logical, mut physical) = (0, 0, 0, 0);
    for device in fs::read_dir("/sys/block").ok()? {
        let device = device.ok()?;
        if !device
            .file_name()
            .to_string_lossy()
            .strip_prefix("zram")
            .is_some_and(|suffix| suffix.as_bytes().first().is_some_and(u8::is_ascii_digit))
        {
            continue;
        }
        let size = fs::read_to_string(device.path().join("disksize"))
            .ok()?
            .trim()
            .parse::<u64>()
            .ok()?;
        if size == 0 {
            continue;
        }
        let values = fs::read_to_string(device.path().join("mm_stat")).ok()?;
        let mut fields = values.split_whitespace();
        logical += fields.next()?.parse::<u64>().ok()?;
        physical += fields.nth(1)?.parse::<u64>().ok()?;
        capacity += size;
        count += 1;
    }
    Some(
        json!({"devices": count, "capacity_bytes": capacity, "logical_bytes": logical, "memory_bytes": physical}),
    )
}

fn kb_value(line: &str) -> Option<(&str, u64)> {
    let (name, value) = line.split_once(':')?;
    let mut fields = value.split_whitespace();
    let amount = fields.next()?.parse::<u64>().ok()?;
    (fields.next() == Some("kB")).then_some((name, amount * 1024))
}

fn rollup(path: &Path) -> io::Result<HashMap<String, u64>> {
    const LIMIT: u64 = 128 * 1024;
    let mut content = String::new();
    File::open(path)?
        .take(LIMIT + 1)
        .read_to_string(&mut content)?;
    if content.len() as u64 > LIMIT {
        return Err(io::Error::other("内存摘要超过读取上限"));
    }
    Ok(content
        .lines()
        .filter_map(kb_value)
        .map(|(key, value)| (key.to_owned(), value))
        .collect())
}

fn private_bytes(values: &HashMap<String, u64>) -> Option<u64> {
    Some(
        values.get("Private_Clean")?
            + values.get("Private_Dirty")?
            + values.get("Private_Hugetlb").unwrap_or(&0),
    )
}

fn mappings(path: &Path, errors: &mut Vec<String>) -> Vec<Value> {
    const LIMIT: u64 = 16 * 1024 * 1024;
    let read = || -> io::Result<(Vec<Value>, bool)> {
        let mut reader = BufReader::new(File::open(path)?.take(LIMIT + 1));
        let mut groups: BTreeMap<String, HashMap<String, u64>> = BTreeMap::new();
        let mut current = String::new();
        let mut line = Vec::new();
        let mut consumed = 0;
        let mut truncated = false;
        loop {
            line.clear();
            let count = reader.by_ref().take(16385).read_until(b'\n', &mut line)?;
            if count == 0 {
                break;
            }
            consumed += count as u64;
            if consumed > LIMIT || count > 16384 {
                truncated = true;
                break;
            }
            let text = String::from_utf8_lossy(&line);
            let mut fields = text.trim_end().splitn(2, char::is_whitespace);
            if fields.next().is_some_and(|first| {
                first.split_once('-').is_some_and(|(a, b)| {
                    !a.is_empty()
                        && !b.is_empty()
                        && a.bytes().chain(b.bytes()).all(|c| c.is_ascii_hexdigit())
                })
            }) {
                let mut rest = fields.next().unwrap_or("");
                for _ in 0..4 {
                    rest = rest
                        .trim_start()
                        .split_once(char::is_whitespace)
                        .map_or("", |(_, rest)| rest);
                }
                let name = rest.trim_start();
                current = if name.is_empty() { "[anonymous]" } else { name }.to_owned();
                if groups.len() >= 4096 && !groups.contains_key(&current) {
                    truncated = true;
                    break;
                }
                groups.entry(current.clone()).or_default();
            } else if let Some(values) = groups.get_mut(&current) {
                if let Some((name, bytes)) = kb_value(&text) {
                    if matches!(
                        name,
                        "Rss"
                            | "Pss"
                            | "Private_Clean"
                            | "Private_Dirty"
                            | "Private_Hugetlb"
                            | "Anonymous"
                    ) {
                        *values.entry(name.into()).or_default() += bytes;
                    }
                }
            }
        }
        let mut rows: Vec<_> = groups.into_iter().collect();
        rows.sort_by_key(|(_, values)| std::cmp::Reverse(values.get("Rss").copied().unwrap_or(0)));
        Ok((rows.into_iter().take(50).map(|(name, values)| json!({"path": name, "rss": values.get("Rss"),
            "pss": values.get("Pss"), "private": private_bytes(&values), "anonymous": values.get("Anonymous")})).collect(), truncated))
    };
    match read() {
        Ok((rows, truncated)) => {
            if truncated {
                errors.push("映射读取达到16MiB/4096路径上限，排行只包含已读取部分".into());
            }
            rows
        }
        Err(error) => {
            errors.push(format!("内存映射（smaps）：{}", error_name(&error)));
            Vec::new()
        }
    }
}

fn open_files(root: &Path, errors: &mut Vec<String>) -> Vec<Value> {
    let mut files = Vec::new();
    let entries = match fs::read_dir(root.join("fd")) {
        Ok(entries) => entries,
        Err(error) => {
            errors.push(format!("打开文件：{}", error_name(&error)));
            return files;
        }
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(fd) = name.to_str().and_then(|name| name.parse::<i32>().ok()) else {
            continue;
        };
        let Ok(path) = fs::read_link(entry.path()) else {
            continue;
        };
        if !path.is_absolute() || !fs::metadata(&path).is_ok_and(|metadata| metadata.is_file()) {
            continue;
        }
        let Ok(info) = fs::read_to_string(root.join("fdinfo").join(name)) else {
            continue;
        };
        let position = info
            .lines()
            .find_map(|line| line.strip_prefix("pos:"))
            .and_then(|value| value.trim().parse::<u64>().ok());
        let mode = info
            .lines()
            .find_map(|line| line.strip_prefix("flags:"))
            .and_then(|value| u32::from_str_radix(value.trim(), 8).ok())
            .map(
                |flags| match (flags & 3, flags & libc::O_APPEND as u32 != 0) {
                    (0, _) => "r",
                    (1, false) => "w",
                    (1, true) => "a",
                    (2, false) => "r+",
                    (2, true) => "a+",
                    _ => "?",
                },
            );
        if files.len() == 1000 {
            errors.push("打开文件快照仅保留前1000项".into());
            break;
        }
        files.push(
            json!({"path": path.to_string_lossy(), "fd": fd, "position": position, "mode": mode}),
        );
    }
    files
}

fn error_name(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::PermissionDenied => "PermissionError",
        io::ErrorKind::NotFound => "FileNotFoundError",
        _ if error.raw_os_error() == Some(libc::ESRCH) => "ProcessLookupError",
        _ => "OSError",
    }
}

fn pidfd(pid: i32) -> io::Result<OwnedFd> {
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // pidfd_open returned a new, uniquely owned descriptor.
    Ok(unsafe { OwnedFd::from_raw_fd(fd as i32) })
}

fn poll(fd: &OwnedFd, timeout: i32) -> io::Result<bool> {
    let mut entry = libc::pollfd {
        fd: fd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    let ready = unsafe { libc::poll(&mut entry, 1, timeout) };
    if ready < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(ready > 0)
}

fn signal_and_wait(fd: &OwnedFd, signal: i32) -> io::Result<bool> {
    let result = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            fd.as_raw_fd(),
            signal,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    if result < 0 {
        return Err(io::Error::last_os_error());
    }
    poll(fd, 1500)
}

fn stop_error(error: io::Error, fallback: &str) -> String {
    match error.raw_os_error() {
        Some(libc::ESRCH) => "进程已经退出，请刷新列表".into(),
        Some(libc::EPERM | libc::EACCES) => "没有权限操作目标进程".into(),
        Some(libc::ENOSYS | libc::EINVAL | libc::EOPNOTSUPP) => {
            "当前内核不支持安全的 pidfd 进程结束".into()
        }
        _ => format!("{fallback}：{error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_sample_uses_the_same_snapshot_as_process_rows() {
        let mut monitor = ProcessMonitor::default();
        let summary = handle(
            "sample",
            json!({"epoch": 1.0, "compact": true}),
            &mut monitor,
        )
        .unwrap();
        assert!(summary.get("samples").is_none());
        assert!(summary.get("controls").is_none());
        assert!(summary["process_count"].as_u64().unwrap() > 0);
        let pid = std::process::id();
        let page = handle("rows", json!({"query":pid.to_string()}), &mut monitor).unwrap();
        let row = page["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["key"][0] == pid)
            .unwrap();
        let detail = handle("lookup", json!({"key":row["key"]}), &mut monitor).unwrap();
        assert_eq!(detail["key"], row["key"]);
        assert!(!detail["points"].as_array().unwrap().is_empty());
    }
}
