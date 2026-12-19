#[cfg(test)]
mod tests {
    use super::*;

    fn rule(dimension: Dimension, value: &str, updated_at: f64) -> Rule {
        Rule {
            id: value.into(),
            name: value.into(),
            dimension,
            value: value.into(),
            updated_at,
            limits: Limits::default(),
        }
    }

    #[test]
    fn precedence_then_recency_and_last_write_win() {
        let mut rules = [
            rule(Dimension::Name, "old", 9.0),
            rule(Dimension::Exe, "/bin/worker", 1.0),
            rule(Dimension::Cmdline, "keyword", 100.0),
            rule(Dimension::Name, "new", 9.0),
        ];
        rank_rules(&mut rules);
        assert_eq!(
            rules.map(|rule| rule.id),
            ["/bin/worker", "new", "old", "keyword"]
        );
    }

    #[test]
    fn rejects_outside_root_and_resource_limits_without_writing() {
        let mut controller = ControlMonitor::default();
        controller.root = Some(PathBuf::from("/tmp"));
        let capabilities = controller.capabilities();
        assert!(!capabilities.cpu);
        assert!(!capabilities.reason.is_empty());
        let limits = Limits {
            memory_high: Some(200),
            memory_max: Some(100),
            ..Default::default()
        };
        assert!(limits.validate().is_err());
        assert!(Limits {
            cpu_weight: Some(10001),
            ..Default::default()
        }
        .validate()
        .is_err());
    }

    #[test]
    fn timeline_preserves_sampler_timestamp_and_gaps() {
        let mut state = ControlMonitor::default();
        for n in 0..121 {
            let t = 1000. + f64::from(n);
            handle(
                "update_pressure",
                json!({"rows":[],"memory_some":if n==120 {None} else {Some(2.)},"sampled_at":t}),
                &mut state,
            )
            .unwrap();
        }
        let result = state.pressure.state();
        assert_eq!(result["samples"].as_array().unwrap().len(), 120);
        assert_eq!(result["samples"][0], json!([1001., 2.]));
        assert_eq!(result["samples"][119], json!([1120., null]));
    }

    #[test]
    fn shadow_candidate_respects_source_policy_and_never_creates_or_changes_groups() {
        let path = std::env::temp_dir().join(format!("redesk-candidate-{}", std::process::id()));
        fs::create_dir(&path).unwrap();
        let group = path.join("background");
        fs::create_dir(&group).unwrap();
        let pid = std::process::id() as i32;
        let row = Row {
            key: Key(pid, 1.),
            name: process_name(pid).unwrap(),
            rss: Some(100 << 20),
        };
        let mut state = ControlMonitor::default();
        state.pressure.config.mode = GuardMode::Shadow;
        state.protected.remove(&pid);
        let candidate = |state: &mut ControlMonitor| {
            state.pressure_candidate(&row, path.clone(), group.clone(), |_| Ok(()))
        };
        fs::write(group.join("memory.high"), "max").unwrap();
        let (lease, baseline) = candidate(&mut state).unwrap().unwrap();
        assert!(baseline.is_none());
        assert_eq!(lease.event()["kind"], "temporary");
        assert_eq!(lease.high_bytes, 80 << 20);
        assert_eq!(fs::read_dir(&path).unwrap().count(), 1);
        fs::write(group.join("memory.high"), "123456").unwrap();
        assert!(candidate(&mut state).is_err()); // independent source policy
        state.groups.insert(
            row.key,
            Group {
                path: group.clone(),
                device: None,
                monitored_device: None,
                active: true,
                retired: false,
                rule: None,
            },
        );
        fs::write(group.join("cgroup.procs"), pid.to_string()).unwrap();
        fs::write(group.join("cgroup.subtree_control"), "").unwrap();
        fs::write(group.join("memory.current"), (200_u64 << 20).to_string()).unwrap();
        assert!(candidate(&mut state).unwrap().is_none()); // stricter existing high
        fs::write(group.join("memory.high"), "max").unwrap();
        let (lease, _) = candidate(&mut state).unwrap().unwrap();
        assert_eq!(lease.event()["kind"], "managed");
        assert_eq!(lease.high_bytes, 160 << 20);
        assert_eq!(
            fs::read_to_string(group.join("memory.high")).unwrap(),
            "max"
        );
        assert_eq!(
            fs::read_to_string(group.join("cgroup.procs")).unwrap(),
            pid.to_string()
        );
        state
            .pressure
            .config
            .allowlist
            .push(row.name.to_lowercase());
        assert!(candidate(&mut state).unwrap().is_none());
        fs::remove_dir_all(path).unwrap();
    }

    #[test]
    fn shadow_lease_has_no_kernel_effect_and_is_not_live() {
        let mut state = ControlMonitor::default();
        state
            .configure_pressure(GuardConfig {
                enabled: true,
                mode: GuardMode::Shadow,
                ..Default::default()
            })
            .unwrap();
        let path = std::env::temp_dir().join(format!("redesk-shadow-{}", std::process::id()));
        fs::create_dir(&path).unwrap();
        fs::write(path.join("memory.high"), "original").unwrap();
        let shadow = Lease {
            key: Key(7, 1.),
            name: "compile".into(),
            group: path.clone(),
            high_bytes: 32 << 20,
            timestamp: timestamp() - 3.,
            source: LeaseSource::Shadow { managed: false },
        };
        state.record_pressure(shadow, None, 12.);
        let v = state.pressure.state();
        assert!(v["active"].is_null());
        assert_eq!(v["shadow_active"]["mode"], "shadow");
        assert_eq!(v["events"][0]["threshold"], 10.);
        assert!(v["diagnostics"]["active"].is_null());
        assert!(state.start_experiment(Phase::Enabled, None).is_err());
        state.restore_pressure("演练结束", false).unwrap();
        let v = state.pressure.state();
        assert_eq!(v["events"][0]["mode"], "shadow");
        assert_eq!(v["events"][0]["action"], "restore");
        assert!(v["events"][0]["duration_seconds"].as_f64().unwrap() >= 3.);
        assert_eq!(
            fs::read_to_string(path.join("memory.high")).unwrap(),
            "original"
        );
        assert_eq!(fs::read_dir(&path).unwrap().count(), 1);
        fs::remove_dir_all(path).unwrap();
    }

    #[test]
    fn switching_to_shadow_rejects_unrestored_live_limit() {
        let path = std::env::temp_dir().join(format!("redesk-switch-{}", std::process::id()));
        fs::create_dir(&path).unwrap();
        let mut state = ControlMonitor::default();
        state.pressure.config.enabled = true;
        state.pressure.config.mode = GuardMode::Live;
        state.pressure.lease = Some(Lease {
            key: Key(9, 1.),
            name: "index".into(),
            group: path.clone(),
            high_bytes: 22222,
            timestamp: timestamp(),
            source: LeaseSource::Managed {
                previous: "max".into(),
            },
        });
        let config = || GuardConfig {
            enabled: true,
            mode: GuardMode::Shadow,
            ..Default::default()
        };
        assert!(state.configure_pressure(config()).is_err());
        assert_eq!(state.pressure.config.mode, GuardMode::Live);
        assert!(state.pressure.lease.is_some());
        fs::write(path.join("not-a-directory"), "").unwrap();
        state.pressure.lease.as_mut().unwrap().group = path.join("not-a-directory/child");
        assert!(state.configure_pressure(config()).is_err()); // ENOTDIR is not ENOENT
        state.pressure.lease.as_mut().unwrap().group = path.clone();
        fs::write(path.join("memory.high"), "22222").unwrap();
        state.configure_pressure(config()).unwrap();
        assert_eq!(fs::read_to_string(path.join("memory.high")).unwrap(), "max");
        assert!(state.pressure.lease.is_none());
        assert_eq!(state.pressure.state()["events"][0]["mode"], "live");
        fs::remove_dir_all(path).unwrap();
    }

    #[test]
    fn pressure_high_has_floor_and_page_alignment() {
        assert_eq!(pressure_high(64 * 1024 * 1024, 4096) % 4096, 0);
        assert_eq!(pressure_high(16 * 1024 * 1024, 4096), 32 * 1024 * 1024);
    }

    #[test]
    fn pressure_restore_preserves_external_edits_and_pauses_until_five_low_samples() {
        let group = std::env::temp_dir().join(format!(
            "redesk-pressure-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&group).unwrap();
        let file = group.join("memory.high");
        let mut state = ControlMonitor::default();
        state.pressure.config.enabled = true;
        for (current, expected) in [("20480", "max"), ("40960", "40960")] {
            fs::write(&file, current).unwrap();
            state.pressure.lease = Some(Lease {
                key: Key(100, 1.0),
                name: "worker".into(),
                group: group.clone(),
                high_bytes: 20480,
                timestamp: 1.0,
                source: LeaseSource::Managed {
                    previous: "max".into(),
                },
            });
            state.restore_pressure("手动恢复", true).unwrap();
            assert_eq!(fs::read_to_string(&file).unwrap(), expected);
            assert!(state.pressure.lease.is_none());
            assert!(state.pressure.paused);
            for _ in 0..4 {
                state.update_pressure(&[], Some(5.0));
                assert!(state.pressure.paused);
            }
            state.update_pressure(&[], Some(5.0));
            assert!(!state.pressure.paused);
        }
        fs::remove_file(file).unwrap();
        fs::remove_dir(group).unwrap();
    }
}

use super::pressure::{self, Diagnostics, Effect, Foreground, GroupSample, Phase};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::CString;
use std::fs::{self, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{self, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::{
    ffi::OsStrExt,
    fs::{MetadataExt, OpenOptionsExt},
};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MOUNT: &str = "/sys/fs/cgroup";
const SCOPE: &str = "所选进程和迁移后创建且未自行移出组的子进程；已有子进程不迁移";
const CPU_DEFAULT: &str = "max 100000";
const MANUAL_FILES: [(&str, &str); 4] = [
    ("cpu.max", CPU_DEFAULT),
    ("cpu.weight", "100"),
    ("memory.high", "max"),
    ("memory.max", "max"),
];

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
pub(super) struct Key(i32, f64);

impl Eq for Key {}
impl Hash for Key {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.hash(state);
        self.1.to_bits().hash(state);
    }
}

impl Key {
    fn verify(self, epoch: f64) -> Result<OwnedFd, String> {
        if self.0 <= 0 || self.1 <= 0.0 {
            return Err("无效的进程身份".into());
        }
        let fd = pidfd(self.0).map_err(|error| error.to_string())?;
        let stat = proc_path(self.0, "stat");
        let data = fs::read(stat).map_err(|error| error.to_string())?;
        let ticks: u64 = String::from_utf8_lossy(&data)
            .rsplit_once(')')
            .and_then(|(_, fields)| fields.split_whitespace().nth(19))
            .and_then(|value| value.parse().ok())
            .ok_or("无法确认进程启动计数")?;
        let rate = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
        if rate <= 0 || epoch <= 0.0 || epoch + ticks as f64 / rate as f64 != self.1 {
            return Err("进程已退出或 PID 已被复用，请重新选择".into());
        }
        ensure_alive(&fd)?;
        Ok(fd)
    }
}

fn proc_path(pid: i32, file: &str) -> PathBuf {
    Path::new("/proc").join(pid.to_string()).join(file)
}

fn pidfd(pid: i32) -> io::Result<OwnedFd> {
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd as i32) })
}

fn ensure_alive(fd: &OwnedFd) -> Result<(), String> {
    let mut entry = libc::pollfd {
        fd: fd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    match unsafe { libc::poll(&mut entry, 1, 0) } {
        0 => Ok(()),
        count if count < 0 => Err(io::Error::last_os_error().to_string()),
        _ => Err("目标进程已退出".into()),
    }
}

fn membership(pid: i32) -> io::Result<PathBuf> {
    let content = fs::read_to_string(proc_path(pid, "cgroup"))?;
    let path = content
        .lines()
        .find_map(|line| line.strip_prefix("0::/"))
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "无法确认 cgroup v2 归属"))?;
    Path::new(MOUNT).join(path).canonicalize()
}

fn read(path: &Path, file: &str) -> io::Result<String> {
    fs::read_to_string(path.join(file)).map(|value| value.trim().to_owned())
}

fn optional(path: &Path, file: &str) -> io::Result<Option<String>> {
    match read(path, file) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn write(path: &Path, file: &str, value: &str) -> io::Result<()> {
    // O_NONBLOCK avoids waiting for reclaim or OOM when changing memory limits.
    OpenOptions::new()
        .write(true)
        .truncate(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path.join(file))?
        .write_all(value.as_bytes())
}

fn number(value: Option<u64>) -> String {
    value.map_or_else(|| "max".into(), |value| value.to_string())
}

fn timestamp() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct Limits {
    cpu_cores: Option<f64>,
    cpu_weight: Option<u64>,
    memory_bytes: Option<u64>,
    #[serde(default)]
    hard_memory: bool,
    memory_high: Option<u64>,
    memory_max: Option<u64>,
    device: Option<String>,
    read_bps: Option<u64>,
    write_bps: Option<u64>,
}

impl Limits {
    fn validate(&self) -> Result<(), String> {
        let logical = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) }.max(1) as f64;
        if self
            .cpu_cores
            .is_some_and(|value| !(0.01..=logical).contains(&value))
        {
            return Err("CPU 核心当量应在 0.01 和逻辑处理器数之间".into());
        }
        if self
            .cpu_weight
            .is_some_and(|value| !(1..=10000).contains(&value))
        {
            return Err("CPU 权重必须是 1 到 10000 的整数".into());
        }
        let bytes = [
            self.memory_bytes,
            self.memory_high,
            self.memory_max,
            self.read_bps,
            self.write_bps,
        ];
        if bytes
            .iter()
            .flatten()
            .any(|value| !(1..=i64::MAX as u64).contains(value))
        {
            return Err("字节数和字节速率必须是有效正整数".into());
        }
        if self.memory_bytes.is_some() && (self.memory_high.is_some() || self.memory_max.is_some())
        {
            return Err("请使用一种内存限额格式".into());
        }
        if let (Some(high), Some(max)) = (self.memory_high, self.memory_max) {
            if high > max {
                return Err("内存软限额不能超过硬限额".into());
            }
        }
        if self.cpu_cores.is_none()
            && self.cpu_weight.is_none()
            && bytes.iter().all(Option::is_none)
        {
            return Err("至少填写一个资源限制".into());
        }
        if self.read_bps.is_some() || self.write_bps.is_some() {
            let valid = self
                .device
                .as_deref()
                .and_then(|device| device.split_once(':'))
                .is_some_and(|(major, minor)| {
                    [major, minor].into_iter().all(|part| {
                        !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())
                    })
                });
            if !valid {
                return Err("I/O 限制需选择 major:minor 形式的真实块设备".into());
            }
        }
        Ok(())
    }

    fn check_capabilities(&self, caps: &Capabilities) -> Result<(), String> {
        for (controller, requested, available) in [
            (
                "cpu",
                self.cpu_cores.is_some() || self.cpu_weight.is_some(),
                caps.cpu,
            ),
            (
                "memory",
                self.memory_bytes.is_some()
                    || self.memory_high.is_some()
                    || self.memory_max.is_some(),
                caps.memory,
            ),
            ("io", self.io_device().is_some(), caps.io),
        ] {
            if requested && !available {
                return Err(format!("{controller} 控制器不可用：{}", caps.reason));
            }
        }
        if let Some(device) = self.io_device() {
            if !Path::new("/sys/dev/block").join(device).exists() {
                return Err("块设备不存在；WSL、网络盘或不支持的挂载不能宣称已限速".into());
            }
        }
        Ok(())
    }

    fn io_device(&self) -> Option<&str> {
        if self.read_bps.is_none() && self.write_bps.is_none() {
            None
        } else {
            self.device.as_deref()
        }
    }

    fn high(&self) -> Option<u64> {
        self.memory_high.or(if self.hard_memory {
            None
        } else {
            self.memory_bytes
        })
    }

    fn max(&self) -> Option<u64> {
        self.memory_max.or(if self.hard_memory {
            self.memory_bytes
        } else {
            None
        })
    }
}

struct Capabilities {
    cpu: bool,
    memory: bool,
    io: bool,
    reason: String,
}

impl Capabilities {
    fn json(self, root: Option<&Path>) -> Value {
        json!({
            "platform": "Linux", "cpu": self.cpu, "memory": self.memory, "memory_soft": self.memory,
            "io": self.io, "reason": self.reason, "root": root.map_or_else(String::new, |path| path.display().to_string()),
            "scope": SCOPE,
            "memory_label": "cgroup memory.current（整组已计费内存，含页缓存，不等同 RSS；迁移前的页仍计费于原组）",
            "io_label": "io.max 指定块设备实际存储 I/O；缓存写入可能不立即落盘",
            "clear_note": "清除本应用限制；进程可留在无限制的受管组，组内其他上级限制仍有效",
        })
    }
}

#[derive(Clone, Copy, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
enum Dimension {
    Cmdline,
    Name,
    Exe,
}

#[derive(Deserialize, Serialize)]
struct Rule {
    id: String,
    name: String,
    dimension: Dimension,
    value: String,
    updated_at: f64,
    limits: Limits,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
struct RuleMatch {
    id: String,
    name: String,
    dimension: Dimension,
    updated_at: f64,
}

impl From<&Rule> for RuleMatch {
    fn from(rule: &Rule) -> Self {
        Self {
            id: rule.id.clone(),
            name: rule.name.clone(),
            dimension: rule.dimension,
            updated_at: rule.updated_at,
        }
    }
}

fn rank_rules(rules: &mut [Rule]) {
    rules.reverse();
    rules.sort_by(|left, right| {
        right
            .dimension
            .cmp(&left.dimension)
            .then_with(|| right.updated_at.total_cmp(&left.updated_at))
    });
}

#[derive(Deserialize)]
struct Row {
    key: Key,
    name: String,
    rss: Option<u64>,
}

fn match_rule<'a>(row: &Row, rules: &'a [Rule]) -> Option<&'a Rule> {
    let mut exe = None;
    let mut cmdline = None;
    rules.iter().find(|rule| match rule.dimension {
        Dimension::Name => row.name == rule.value,
        Dimension::Exe => exe
            .get_or_insert_with(|| fs::read_link(proc_path(row.key.0, "exe")).ok())
            .as_ref()
            .is_some_and(|path| path.as_os_str() == rule.value.as_str()),
        Dimension::Cmdline => cmdline
            .get_or_insert_with(|| {
                fs::read(proc_path(row.key.0, "cmdline")).ok().map(|data| {
                    let cmdline = String::from_utf8_lossy(&data);
                    cmdline
                        .strip_suffix('\0')
                        .unwrap_or(&cmdline)
                        .replace('\0', " ")
                })
            })
            .as_ref()
            .is_some_and(|text| text.contains(&rule.value)),
    })
}

struct Group {
    path: PathBuf,
    device: Option<String>,
    monitored_device: Option<String>,
    rule: Option<RuleMatch>,
    active: bool,
    retired: bool,
}

pub(super) struct ControlMonitor {
    root: Option<PathBuf>,
    epoch: f64,
    protected: HashSet<i32>,
    groups: HashMap<Key, Group>,
    next_group: u64,
    pressure: PressureGuard,
}

impl Default for ControlMonitor {
    fn default() -> Self {
        Self {
            root: std::env::var_os("REDESK_CGROUP_ROOT")
                .filter(|path| !path.is_empty())
                .map(PathBuf::from),
            epoch: fs::read_to_string("/proc/stat")
                .ok()
                .and_then(|data| {
                    data.lines()
                        .find_map(|line| line.strip_prefix("btime ")?.parse().ok())
                })
                .unwrap_or_default(),
            protected: HashSet::from([1, std::process::id() as i32, unsafe { libc::getppid() }]),
            groups: HashMap::new(),
            next_group: 0,
            pressure: PressureGuard::default(),
        }
    }
}

impl ControlMonitor {
    fn capabilities(&self) -> Capabilities {
        let result = (|| {
            let configured = self.root.as_ref().ok_or("未配置 REDESK_CGROUP_ROOT。需由 systemd Delegate=yes 或管理员委派 cgroup v2 子树，并在上级启用 cpu、memory、io 控制器；本应用不提权。")?;
            let root = configured.canonicalize().map_err(|_| "无法打开委派子树")?;
            let mount = Path::new(MOUNT);
            if root == mount || !root.starts_with(mount) {
                return Err("只接受 cgroup v2 挂载内的专用委派子树，不能使用挂载根目录");
            }
            if !mount.join("cgroup.controllers").exists() {
                return Err("当前环境未挂载 cgroup v2");
            }
            for path in [&root, &root.join("cgroup.procs")] {
                let path =
                    CString::new(path.as_os_str().as_bytes()).map_err(|_| "无效的委派路径")?;
                if unsafe { libc::access(path.as_ptr(), libc::W_OK) } != 0 {
                    return Err("委派子树不可写，请核对目录和 cgroup.procs 权限；未尝试提权");
                }
            }
            read(&root, "cgroup.subtree_control").map_err(|_| "无法读取委派子树控制器")
        })();
        let mut caps = Capabilities {
            cpu: false,
            memory: false,
            io: false,
            reason: String::new(),
        };
        match result {
            Err(reason) => caps.reason = reason.into(),
            Ok(controllers) => {
                let enabled = |name| controllers.split_whitespace().any(|item| item == name);
                caps.cpu = enabled("cpu");
                caps.memory = enabled("memory");
                caps.io = enabled("io");
                let missing: Vec<_> = [("cpu", caps.cpu), ("io", caps.io), ("memory", caps.memory)]
                    .into_iter()
                    .filter_map(|(name, enabled)| (!enabled).then_some(name))
                    .collect();
                if !missing.is_empty() {
                    caps.reason = format!("上级未委派或未启用控制器：{}", missing.join("、"));
                }
            }
        }
        caps
    }

    fn new_group(&mut self, parent: &Path, pid: i32, guard: bool) -> io::Result<PathBuf> {
        let prefix = if guard { "redesk-guard" } else { "redesk" };
        loop {
            self.next_group += 1;
            let group = parent.join(format!(
                "{prefix}-{pid}-{}-{}",
                std::process::id(),
                self.next_group
            ));
            match fs::create_dir(&group) {
                Ok(()) => return Ok(group),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
    }

    fn root(&self) -> Result<PathBuf, String> {
        self.root
            .as_ref()
            .ok_or("未配置委派子树")?
            .canonicalize()
            .map_err(|error| error.to_string())
    }

    fn manual_apply(
        &mut self,
        key: Key,
        limits: &Limits,
        rule: Option<RuleMatch>,
    ) -> Result<Value, String> {
        if self.protected.contains(&key.0) {
            return Err("不限制本应用自身或系统基础进程".into());
        }
        limits.check_capabilities(&self.capabilities())?;
        let root = self.root()?;
        let fd = key.verify(self.epoch)?;
        let source = membership(key.0).map_err(|error| error.to_string())?;
        if !source.starts_with(&root) {
            return Err(
                "目标不在委派子树内；请在该委派环境中启动目标后重选，不迁移系统其他组的进程".into(),
            );
        }
        self.restore_for(key)?;
        // Restore of a temporary pressure group can move the process back to its own group.
        let source = membership(key.0).map_err(|error| error.to_string())?;
        if !source.starts_with(&root) {
            return Err("目标不在委派子树内".into());
        }
        let existing = self.groups.get(&key);
        let old_device = existing.and_then(|entry| entry.device.clone());
        let path = if let Some(existing) = existing {
            existing.path.clone()
        } else {
            self.new_group(&root, key.0, false)
                .map_err(|error| error.to_string())?
        };
        let created = !self.groups.contains_key(&key);
        let values = [
            limits.cpu_cores.map_or_else(
                || CPU_DEFAULT.into(),
                |value| format!("{} 100000", (value * 100_000.0).round_ties_even() as u64),
            ),
            limits.cpu_weight.unwrap_or(100).to_string(),
            number(limits.high()),
            number(limits.max()),
        ];
        let device = limits.io_device();
        let mut changes = Vec::new();
        let applied = (|| {
            let previous_io = if old_device.is_some() || device.is_some() {
                read(&path, "io.max").map_err(|error| error.to_string())?
            } else {
                String::new()
            };
            for ((name, _), value) in MANUAL_FILES.into_iter().zip(&values) {
                if let Some(old) = optional(&path, name).map_err(|error| error.to_string())? {
                    changes.push((name, old));
                    write(&path, name, value).map_err(|error| error.to_string())?;
                }
            }
            let previous_io_for = |id: &str| {
                previous_io
                    .lines()
                    .find(|line| line.split_whitespace().next() == Some(id))
                    .map_or_else(|| format!("{id} rbps=max wbps=max"), str::to_owned)
            };
            if let Some(old) = old_device.as_deref().filter(|old| Some(*old) != device) {
                changes.push(("io.max", previous_io_for(old)));
                write(&path, "io.max", &format!("{old} rbps=max wbps=max"))
                    .map_err(|error| error.to_string())?;
            }
            if let Some(device) = device {
                changes.push(("io.max", previous_io_for(device)));
                write(
                    &path,
                    "io.max",
                    &format!(
                        "{device} rbps={} wbps={}",
                        number(limits.read_bps),
                        number(limits.write_bps)
                    ),
                )
                .map_err(|error| error.to_string())?;
            }
            ensure_alive(&fd)?;
            if membership(key.0).map_err(|error| error.to_string())? != source {
                return Err("目标进程已离开原组".into());
            }
            if source != path {
                write(&path, "cgroup.procs", &key.0.to_string())
                    .map_err(|error| error.to_string())?;
            }
            ensure_alive(&fd)?;
            Ok(())
        })();
        if let Err(error) = applied {
            let mut rollback = Vec::new();
            for (name, old) in changes.into_iter().rev() {
                if let Err(error) = write(&path, name, &old) {
                    rollback.push(error.to_string());
                }
            }
            if created {
                if let Err(error) = fs::remove_dir(&path) {
                    rollback.push(error.to_string());
                    self.groups.insert(
                        key,
                        Group {
                            path,
                            device: device.map(str::to_owned),
                            monitored_device: None,
                            active: false,
                            rule,
                            retired: true,
                        },
                    );
                }
            }
            return Err(if rollback.is_empty() {
                error
            } else {
                format!("{error}；回滚未完成：{}", rollback.join("；"))
            });
        }
        let device = device.map(str::to_owned);
        let monitored_device = device.clone().or_else(|| {
            self.groups
                .get(&key)
                .and_then(|group| group.monitored_device.clone())
        });
        self.groups.insert(
            key,
            Group {
                path: path.clone(),
                device: device.clone(),
                monitored_device,
                rule,
                active: true,
                retired: false,
            },
        );
        Ok(json!({"scope": SCOPE, "group": path, "device": device,
            "memory_metric": "memory.current", "memory_mode": if limits.max().is_some() { "hard" } else { "pressure" }}))
    }

    fn clear(&mut self, key: Key, manual: bool) -> Result<(), String> {
        self.restore_for(key)?;
        let group = self
            .groups
            .get_mut(&key)
            .ok_or("该进程没有本应用管理的限制")?;
        clear_group(group).map_err(|error| error.to_string())?;
        if manual {
            group.rule = None;
        }
        Ok(())
    }

    fn retire(&mut self, key: Key) -> Result<(), String> {
        self.clear(key, false)?;
        let record = self.groups.get_mut(&key).unwrap();
        match fs::remove_dir(&record.path) {
            Ok(()) => {
                self.groups.remove(&key);
            }
            Err(_) => record.retired = true, // Descendants may still occupy the now unlimited group.
        }
        Ok(())
    }

    fn usage(&self, key: Key) -> Result<Value, String> {
        let group = self.groups.get(&key).ok_or("该进程没有本应用管理的限制")?;
        let memory = optional(&group.path, "memory.current")
            .map_err(|error| error.to_string())?
            .and_then(|value| value.parse::<u64>().ok());
        let device = group.monitored_device.as_deref();
        let mut counters = json!({"device": device, "read_bytes": null, "write_bytes": null});
        if let Some(device) = device {
            if let Some(data) =
                optional(&group.path, "io.stat").map_err(|error| error.to_string())?
            {
                if let Some(line) = data
                    .lines()
                    .find(|line| line.split_whitespace().next() == Some(device))
                {
                    for part in line.split_whitespace().skip(1) {
                        if let Some((field, value)) = part.split_once('=') {
                            match field {
                                "rbytes" => {
                                    counters["read_bytes"] = json!(value.parse::<u64>().ok())
                                }
                                "wbytes" => {
                                    counters["write_bytes"] = json!(value.parse::<u64>().ok())
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
        }
        Ok(json!({"memory": memory, "io": counters}))
    }

    fn rules(&mut self, rows: &[Row], mut rules: Vec<Rule>) -> Vec<Value> {
        let mut changes = Vec::new();
        let live: HashSet<_> = rows.iter().map(|row| row.key).collect();
        let gone: Vec<_> = self
            .groups
            .iter()
            .filter_map(|(&key, group)| {
                (group.rule.is_some() && !group.retired && !live.contains(&key)).then_some(key)
            })
            .collect();
        for key in gone {
            if self.retire(key).is_ok() {
                changes.push(json!({"action": "retire", "key": key}));
            }
        }
        if rules.is_empty()
            && !self
                .groups
                .values()
                .any(|group| group.rule.is_some() && !group.retired)
        {
            return changes;
        }
        let caps = self.capabilities();
        if !caps.cpu && !caps.memory && !caps.io {
            return changes;
        }
        rank_rules(&mut rules);
        for row in rows {
            let previous = self.groups.get(&row.key);
            if self.protected.contains(&row.key.0)
                || previous.is_some_and(|group| group.rule.is_none() || group.retired)
            {
                continue;
            }
            let Some(rule) = match_rule(row, &rules) else {
                if let Some(group) = previous.filter(|group| group.active) {
                    let rule = group.rule.clone();
                    if self.clear(row.key, false).is_ok() {
                        changes.push(json!({"action": "clear", "key": row.key, "rule": rule}));
                    }
                }
                continue;
            };
            let matched = RuleMatch::from(rule);
            if previous.is_some_and(|group| {
                group.active
                    && group.rule.as_ref() == Some(&matched)
                    && membership(row.key.0).is_ok_and(|path| path == group.path)
            }) {
                continue;
            }
            if let Ok(native) = self.manual_apply(row.key, &rule.limits, Some(matched.clone())) {
                changes.push(json!({"action": "apply", "key": row.key,
                    "rule": matched, "limits": rule.limits, "native": native}));
            }
        }
        changes
    }

    fn shutdown(&mut self) -> Result<(), String> {
        let mut errors = Vec::new();
        if let Err(error) = self.restore_pressure("ReDesk 正在关闭", false) {
            errors.push(error);
        }
        self.groups.retain(|_, group| {
            match clear_group(group) {
                Ok(()) => {
                    let _ = fs::remove_dir(&group.path); // Leave populated groups unlimited on shutdown.
                    false
                }
                Err(error) => {
                    errors.push(error.to_string());
                    true
                }
            }
        });
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("；"))
        }
    }
}

fn clear_group(group: &mut Group) -> io::Result<()> {
    if group.path.exists() {
        for (file, value) in MANUAL_FILES {
            if group.path.join(file).exists() {
                write(&group.path, file, value)?;
            }
        }
        if let Some(device) = &group.device {
            write(
                &group.path,
                "io.max",
                &format!("{device} rbps=max wbps=max"),
            )?;
        }
    }
    group.active = false;
    group.device = None;
    Ok(())
}

impl Drop for ControlMonitor {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

const CRITICAL_NAMES: &[&str] = &[
    "systemd",
    "systemd-logind",
    "systemd-udevd",
    "dbus-daemon",
    "dbus-broker",
    "redesk",
    "redesk-python",
    "gnome-shell",
    "gnome-session-b",
    "kwin_wayland",
    "kwin_x11",
    "plasmashell",
    "cinnamon",
    "xfwm4",
    "xfce4-session",
    "mate-session",
    "mutter",
    "xorg",
    "xwayland",
    "sway",
    "weston",
    "hyprland",
];
const SOURCE_DEFAULTS: &[(&str, &str)] = &[
    ("cpu.max", CPU_DEFAULT),
    ("cpu.weight", "100"),
    ("memory.high", "max"),
    ("memory.max", "max"),
    ("memory.swap.max", "max"),
    ("memory.low", "0"),
    ("memory.min", "0"),
    ("memory.oom.group", "0"),
    ("memory.zswap.max", "max"),
    ("cpuset.cpus", ""),
    ("cpuset.mems", ""),
    ("cpu.idle", "0"),
    ("cpu.uclamp.min", "0.00"),
    ("cpu.uclamp.max", "max"),
    ("io.max", ""),
    ("io.weight", "default 100"),
    ("pids.max", "max"),
];

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum GuardMode {
    #[default]
    Live,
    Shadow,
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
struct GuardConfig {
    #[serde(default)] // Older clients sent live policies without a mode.
    mode: GuardMode,
    enabled: bool,
    threshold: f64,
    low_priority: Vec<String>,
    allowlist: Vec<String>,
}

impl Default for GuardConfig {
    fn default() -> Self {
        Self {
            mode: GuardMode::Shadow,
            enabled: false,
            threshold: 10.0,
            low_priority: Vec::new(),
            allowlist: Vec::new(),
        }
    }
}

enum LeaseSource {
    Shadow {
        managed: bool,
    },
    Managed {
        previous: String,
    },
    Temporary {
        path: PathBuf,
        device: u64,
        inode: u64,
    },
}

struct Lease {
    key: Key,
    name: String,
    group: PathBuf,
    high_bytes: u64,
    timestamp: f64,
    source: LeaseSource,
}

impl Lease {
    fn shadow(&self) -> bool {
        matches!(self.source, LeaseSource::Shadow { .. })
    }
    fn validation_group(&self) -> Option<&Path> {
        (!matches!(self.source, LeaseSource::Shadow { managed: false })).then_some(&self.group)
    }
    fn event(&self) -> Value {
        json!({"key": self.key, "name": self.name, "mode": if self.shadow() {"shadow"} else {"live"}, "kind": match self.source {
            LeaseSource::Shadow { managed } => if managed {"managed"} else {"temporary"},
            LeaseSource::Managed { .. } => "managed",
            LeaseSource::Temporary { .. } => "temporary",
        }, "high_bytes": self.high_bytes, "timestamp": self.timestamp})
    }

    fn restore_destination(&self) -> &Path {
        match &self.source {
            LeaseSource::Shadow { .. } | LeaseSource::Managed { .. } => &self.group,
            LeaseSource::Temporary { path, .. } => path,
        }
    }

    fn restore(&self) -> Result<&'static str, String> {
        let restore = || -> io::Result<&'static str> {
            // Path::exists also returns false on lookup errors. Only ENOENT
            // establishes that the old group is gone; otherwise keep the lease.
            match fs::metadata(&self.group) {
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(""),
                Err(error) => return Err(error),
            }
            match &self.source {
                LeaseSource::Shadow { .. } => return Ok(""),
                LeaseSource::Managed { previous } => {
                    if read(&self.group, "memory.high")? == self.high_bytes.to_string() {
                        write(&self.group, "memory.high", previous)?;
                    }
                }
                LeaseSource::Temporary {
                    path,
                    device,
                    inode,
                } => {
                    write(&self.group, "memory.high", "max")?;
                    let members = group_members(&self.group)?;
                    if !path
                        .metadata()
                        .is_ok_and(|meta| meta.dev() == *device && meta.ino() == *inode)
                    {
                        if members.is_empty() {
                            fs::remove_dir(&self.group)?;
                        }
                        return Ok("原 cgroup 已失效，临时组的限额已解除。");
                    }
                    for pid in members {
                        match pidfd(pid) {
                            Ok(fd) => {
                                if ensure_alive(&fd).is_ok()
                                    && membership(pid).is_ok_and(|path| path == self.group)
                                {
                                    match write(path, "cgroup.procs", &pid.to_string()) {
                                        Err(error) if error.raw_os_error() == Some(libc::ESRCH) => {
                                        }
                                        result => result?,
                                    }
                                }
                            }
                            Err(error) if error.raw_os_error() == Some(libc::ESRCH) => {}
                            Err(error) => return Err(error),
                        }
                    }
                    fs::remove_dir(&self.group)?;
                }
            }
            Ok("")
        };
        restore().map_err(|error| error.to_string())
    }
}

#[derive(Default)]
struct PressureGuard {
    config: GuardConfig,
    lease: Option<Lease>,
    restore_reason: Option<String>,
    paused: bool,
    recovered: u8,
    events: VecDeque<Value>,
    message: String,
    diagnostics: Diagnostics,
    samples: VecDeque<(f64, Option<f64>)>,
}

impl PressureGuard {
    fn event(&mut self, event: Value) {
        if self.events.len() == 20 {
            self.events.pop_back();
        }
        self.events.push_front(event);
    }

    fn state(&self) -> Value {
        json!({"config": self.config, "active": self.lease.as_ref().filter(|l|!l.shadow()).map(Lease::event),
            "shadow_active":self.lease.as_ref().filter(|l|l.shadow()).map(Lease::event), "samples":self.samples,
            "paused": self.paused, "events": self.events, "message": self.message,
            "diagnostics": self.diagnostics.state()})
    }
}

fn group_members(group: &Path) -> io::Result<Vec<i32>> {
    read(group, "cgroup.procs")?
        .split_whitespace()
        .map(|part| {
            part.parse()
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
        })
        .collect()
}

fn process_name(pid: i32) -> io::Result<String> {
    let comm = fs::read(proc_path(pid, "comm"))?;
    let comm = comm.strip_suffix(b"\n").unwrap_or(&comm);
    if comm.len() >= 15 {
        if let Ok(body) = fs::read(proc_path(pid, "cmdline")) {
            if let Some(arg) = body.split(|&byte| byte == 0).next() {
                let name = arg.rsplit(|&byte| byte == b'/').next().unwrap_or_default();
                if name.starts_with(comm) {
                    return Ok(String::from_utf8_lossy(name).into_owned());
                }
            }
        }
    }
    Ok(String::from_utf8_lossy(comm).into_owned())
}

fn group_pressure_allowed(
    key: Key,
    name: &str,
    group: Option<&Path>,
    protected: &HashSet<i32>,
    allowlist: &[String],
) -> Result<bool, String> {
    let checked = || -> io::Result<bool> {
        if process_name(key.0)? != name {
            return Ok(false);
        }
        let members = match group {
            Some(group) => {
                if !read(group, "cgroup.subtree_control")?.is_empty() {
                    return Ok(false);
                }
                group_members(group)?
            }
            None => vec![key.0],
        };
        if !members.contains(&key.0) {
            return Ok(false);
        }
        for pid in members {
            if protected.contains(&pid) {
                return Ok(false);
            }
            let allowed = (|| -> io::Result<bool> {
                let status = fs::read(proc_path(pid, "status"))?;
                let uid = String::from_utf8_lossy(&status).lines().find_map(|line| {
                    line.strip_prefix("Uid:")?
                        .split_whitespace()
                        .nth(1)?
                        .parse::<u32>()
                        .ok()
                });
                let name = process_name(pid)?.to_lowercase();
                let score = fs::read_to_string(proc_path(pid, "oom_score_adj"))?
                    .trim()
                    .parse::<i32>()
                    .ok();
                Ok(uid == Some(unsafe { libc::geteuid() })
                    && score.is_some_and(|score| score > -900)
                    && !CRITICAL_NAMES.contains(&name.as_str())
                    && !allowlist.contains(&name))
            })();
            match allowed {
                Ok(true) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound && pid != key.0 => {}
                Ok(false) => return Ok(false),
                Err(error) => return Err(error),
            }
        }
        Ok(true)
    };
    checked().map_err(|error| error.to_string())
}

fn pressure_high(usage: u64, page_size: u64) -> u64 {
    (usage.saturating_mul(4) / 5 / page_size * page_size).max(32 * 1024 * 1024)
}

impl ControlMonitor {
    fn pressure_apply(
        &mut self,
        row: &Row,
    ) -> Result<Option<(Lease, Option<(GroupSample, String)>)>, String> {
        let fd = row.key.verify(self.epoch)?;
        let root = self.root()?;
        let source = membership(row.key.0).map_err(|error| error.to_string())?;
        self.pressure_candidate(row, root, source, |source| {
            ensure_alive(&fd)?;
            if membership(row.key.0).map_err(|error| error.to_string())? != source {
                return Err("目标进程已离开原组".into());
            }
            Ok(())
        })
    }

    fn pressure_candidate(
        &mut self,
        row: &Row,
        root: PathBuf,
        source: PathBuf,
        recheck: impl Fn(&Path) -> Result<(), String>,
    ) -> Result<Option<(Lease, Option<(GroupSample, String)>)>, String> {
        let still_in_group = || recheck(&source);
        if !source.starts_with(&root) {
            return Err("目标不在 ReDesk 的 cgroup 委派子树内".into());
        }
        let record = self.groups.get(&row.key);
        if record.is_some_and(|group| source != group.path) {
            return Err("目标已离开原受管组".into());
        }
        let verified_group = record.map(|group| group.path.as_path());
        if !group_pressure_allowed(
            row.key,
            &row.name,
            verified_group,
            &self.protected,
            &self.pressure.config.allowlist,
        )? {
            return Ok(None);
        }
        let usage = if record.is_some() {
            read(&source, "memory.current")
                .map_err(|error| error.to_string())?
                .parse::<u64>()
                .map_err(|error| error.to_string())?
        } else {
            row.rss.unwrap_or_default()
        };
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) }.max(1) as u64;
        let high_bytes = pressure_high(usage, page_size);
        if high_bytes >= usage {
            return Ok(None);
        }
        // All candidate, identity, source-policy and lower-limit checks are shared.
        // A shadow decision returns BEFORE any mkdir, controller write, or migration.
        let shadow = |managed: bool| {
            (
                Lease {
                    key: row.key,
                    name: row.name.clone(),
                    group: source.clone(),
                    high_bytes,
                    timestamp: timestamp(),
                    source: LeaseSource::Shadow { managed },
                },
                None,
            )
        };
        let (group, lease_source, baseline, before_high) = if record.is_some() {
            let previous = read(&source, "memory.high").map_err(|error| error.to_string())?;
            if previous
                .parse::<u64>()
                .is_ok_and(|previous| previous <= high_bytes)
            {
                return Ok(None);
            }
            still_in_group()?;
            if self.pressure.config.mode == GuardMode::Shadow {
                return Ok(Some(shadow(true)));
            }
            let baseline = GroupSample::read(&source);
            write(&source, "memory.high", &high_bytes.to_string())
                .map_err(|error| error.to_string())?;
            let before_high = previous.clone();
            (
                source,
                LeaseSource::Managed { previous },
                baseline,
                before_high,
            )
        } else {
            if self.groups.values().any(|group| group.path == source) {
                return Err("目标属于另一 ReDesk 受管组".into());
            }
            if source != root {
                for &(file, default) in SOURCE_DEFAULTS {
                    if optional(&source, file)
                        .map_err(|error| error.to_string())?
                        .is_some_and(|value| value != default)
                    {
                        return Err("目标原组已有独立资源策略，不自动迁移".into());
                    }
                }
            }
            if self.pressure.config.mode == GuardMode::Shadow {
                still_in_group()?;
                return Ok(Some(shadow(false)));
            }
            let identity = source.metadata().map_err(|error| error.to_string())?;
            let parent = if source == root {
                &source
            } else {
                source.parent().unwrap()
            };
            let group = self
                .new_group(parent, row.key.0, true)
                .map_err(|error| error.to_string())?;
            let baseline = GroupSample::read(&group);
            let before_high = read(&group, "memory.high").unwrap_or_else(|_| "max".into());
            let applied = (|| {
                write(&group, "memory.high", &high_bytes.to_string())
                    .map_err(|error| error.to_string())?;
                still_in_group()?;
                write(&group, "cgroup.procs", &row.key.0.to_string())
                    .map_err(|error| error.to_string())
            })();
            if let Err(error) = applied {
                return match fs::remove_dir(&group) {
                    Ok(()) => Err(error),
                    Err(rollback) => {
                        let reset = write(&group, "memory.high", "max").err();
                        Err(format!(
                            "{error}；清理临时组失败：{rollback}{}",
                            reset.map_or_else(String::new, |error| format!(
                                "；解除临时限额失败：{error}"
                            ))
                        ))
                    }
                };
            }
            (
                group,
                LeaseSource::Temporary {
                    path: source,
                    device: identity.dev(),
                    inode: identity.ino(),
                },
                baseline,
                before_high,
            )
        };
        let lease = Lease {
            key: row.key,
            name: row.name.clone(),
            group,
            high_bytes,
            timestamp: timestamp(),
            source: lease_source,
        };
        Ok(Some((lease, Some((baseline, before_high)))))
    }

    fn configure_pressure(&mut self, config: GuardConfig) -> Result<(), String> {
        if !(0.1..=100.0).contains(&config.threshold)
            || config
                .low_priority
                .iter()
                .chain(&config.allowlist)
                .any(|item| item.trim().is_empty())
        {
            return Err("无效的内存压力护栏策略".into());
        }
        let changed = self.pressure.config != config;
        if changed {
            // Do not advertise shadow/disabled while a live limit is outstanding.
            self.restore_pressure(
                if !config.enabled {
                    "护栏已关闭"
                } else {
                    "护栏策略已更新"
                },
                false,
            )?;
            self.pressure
                .diagnostics
                .cancel("护栏开关或策略已修改，窗口已取消");
            self.pressure.recovered = 0;
            self.pressure.message.clear();
        }
        if !config.enabled {
            self.pressure.paused = false;
        }
        self.pressure.config = config;
        Ok(())
    }

    fn restore_pressure(&mut self, reason: &str, manual: bool) -> Result<(), String> {
        let guard = &mut self.pressure;
        if manual {
            guard.paused = true;
            guard.recovered = 0;
            guard.diagnostics.cancel("已手动恢复或覆盖护栏，窗口已取消");
        }
        if let Some(lease) = &guard.lease {
            if lease.shadow() {
                let mut event = lease.event();
                let now = timestamp();
                event["action"] = json!("restore");
                event["reason"] = json!(reason);
                event["timestamp"] = json!(now);
                event["duration_seconds"] = json!((now - lease.timestamp).max(0.));
                event["threshold"] = json!(guard.config.threshold);
                guard.lease = None;
                guard.message = reason.into();
                guard.event(event);
                return Ok(());
            }
            guard.restore_reason = Some(reason.into());
            guard
                .diagnostics
                .observe_effect(timestamp(), pressure::read_psi(pressure::SYSTEM_PSI));
            let note = match lease.restore() {
                Ok(note) => note,
                Err(error) => {
                    guard.message = format!("恢复未完成：{error}");
                    return Err(error);
                }
            };
            let reason = if note.is_empty() { reason } else { note };
            let mut event = lease.event();
            event["action"] = json!("restore");
            event["reason"] = json!(reason);
            let restored_at = timestamp();
            event["timestamp"] = json!(restored_at);
            event["duration_seconds"] = json!((restored_at - lease.timestamp).max(0.));
            event["threshold"] = json!(guard.config.threshold);
            guard.diagnostics.restore(
                restored_at,
                &reason,
                read(lease.restore_destination(), "memory.high").ok(),
            );
            guard.lease = None;
            guard.restore_reason = None;
            guard.message = reason.into();
            guard.event(event);
        }
        Ok(())
    }

    fn restore_for(&mut self, key: Key) -> Result<(), String> {
        if self
            .pressure
            .lease
            .as_ref()
            .is_some_and(|lease| lease.key == key)
        {
            self.restore_pressure("进程限额已由用户或持久化规则接管", true)?;
        }
        Ok(())
    }

    fn foreground(&self, key: Key) -> Result<Foreground, String> {
        let fd = key.verify(self.epoch)?;
        let path = membership(key.0).map_err(|error| error.to_string())?;
        let metadata = path.metadata().map_err(|error| error.to_string())?;
        ensure_alive(&fd)?;
        Ok(Foreground {
            key,
            path,
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }

    fn start_experiment(&mut self, phase: Phase, key: Option<Key>) -> Result<Value, String> {
        let config = &self.pressure.config;
        if config.enabled != (phase == Phase::Enabled) {
            return Err("请先把护栏切换到当前窗口所需的开关状态".into());
        }
        if phase == Phase::Enabled {
            if config.mode == GuardMode::Shadow {
                return Err("演练不会改变限额，不能记为实控实验组".into());
            }
            let capabilities = self.capabilities();
            if !capabilities.memory {
                return Err(capabilities.reason);
            }
            if self.pressure.paused {
                return Err("请等待护栏退出暂停状态".into());
            }
        }
        if self.pressure.restore_reason.is_some() {
            return Err("请等待现有限额恢复后再记录".into());
        }
        let foreground = match phase {
            Phase::Baseline => key.map(|key| self.foreground(key)).transpose()?,
            Phase::Enabled => self
                .pressure
                .diagnostics
                .baseline_foreground()
                .map(|target| self.foreground(target.key))
                .transpose()?,
        };
        let policy = json!({"threshold":config.threshold, "low_priority":config.low_priority, "allowlist":config.allowlist});
        let diagnostics = &mut self.pressure.diagnostics;
        let now = timestamp();
        if !diagnostics.recording() {
            diagnostics.observe_effect(now, pressure::read_psi(pressure::SYSTEM_PSI));
        }
        diagnostics.start(phase, policy, now, foreground)?;
        Ok(self.pressure.state())
    }

    fn sample_diagnostics(&mut self) {
        if self.pressure.diagnostics.active.is_none() && !self.pressure.diagnostics.recording() {
            return;
        }
        if self
            .pressure
            .diagnostics
            .foreground()
            .is_some_and(|target| self.foreground(target.key).as_ref().ok() != Some(target))
        {
            self.pressure
                .diagnostics
                .cancel("所选前台进程已退出或更换 cgroup，窗口已取消");
        }
        let system = pressure::read_psi(pressure::SYSTEM_PSI);
        self.pressure
            .diagnostics
            .observe_effect(timestamp(), system);
        self.pressure.diagnostics.tick(system);
    }

    fn update_pressure(&mut self, rows: &[Row], sample: Option<f64>) {
        if let Some(reason) = self.pressure.restore_reason.clone() {
            let _ = self.restore_pressure(&reason, false);
            return;
        }
        let Some(pressure) = sample.filter(|_| self.pressure.config.enabled) else {
            self.pressure.recovered = 0;
            let _ = self.restore_pressure(
                if self.pressure.config.enabled {
                    "内存 PSI 不可用"
                } else {
                    "护栏已关闭"
                },
                false,
            );
            return;
        };
        if pressure <= self.pressure.config.threshold / 2.0 {
            self.pressure.recovered = self.pressure.recovered.saturating_add(1);
            if self.pressure.recovered >= 5 {
                self.pressure.paused = false;
                let _ = self.restore_pressure("内存压力已恢复", false);
                return;
            }
        } else {
            self.pressure.recovered = 0;
        }
        let config = &self.pressure.config;
        if let Some(lease) = &self.pressure.lease {
            let allowed = !self.pressure.paused
                && config.low_priority.contains(&lease.name.to_lowercase())
                && lease.key.verify(self.epoch).is_ok()
                && membership(lease.key.0).is_ok_and(|path| path == lease.group)
                && group_pressure_allowed(
                    lease.key,
                    &lease.name,
                    lease.validation_group(),
                    &self.protected,
                    &config.allowlist,
                )
                .unwrap_or(false);
            if !allowed {
                let _ = self.restore_pressure("目标已离开、进入白名单或不再符合护栏策略", false);
            }
            return;
        }
        if self.pressure.paused || pressure < config.threshold || config.low_priority.is_empty() {
            return;
        }
        let caps = self.capabilities();
        if !caps.memory {
            self.pressure.message = caps.reason;
            return;
        }
        let mut candidates: Vec<_> = rows
            .iter()
            .filter_map(|row| {
                let name = row.name.to_lowercase();
                let rank = config.low_priority.iter().position(|item| item == &name)?;
                let rss = row.rss.filter(|&rss| rss >= 64 * 1024 * 1024)?;
                if config.allowlist.contains(&name) || self.protected.contains(&row.key.0) {
                    return None;
                }
                Some((rank, std::cmp::Reverse(rss), row))
            })
            .collect();
        candidates.sort_by_key(|&(rank, rss, _)| (rank, rss));
        self.pressure.message = "未发现符合护栏条件且可继续收紧的进程".into();
        for (_, _, row) in candidates {
            match self.pressure_apply(row) {
                Ok(None) => {}
                Err(error) => self.pressure.message = format!("无法保护 {}：{error}", row.name),
                Ok(Some((lease, baseline))) => {
                    self.record_pressure(lease, baseline, pressure);
                    break;
                }
            }
        }
    }
    fn record_pressure(
        &mut self,
        lease: Lease,
        baseline: Option<(GroupSample, String)>,
        pressure: f64,
    ) {
        if let Some((sample, before)) = baseline {
            self.pressure.diagnostics.apply(Effect::with_baseline(
                lease.key,
                lease.name.clone(),
                lease.group.clone(),
                before,
                lease.high_bytes,
                lease.timestamp,
                pressure,
                sample,
                pressure::read_psi(pressure::SYSTEM_PSI),
            ));
        }
        let mut event = lease.event();
        event["action"] = json!("apply");
        event["reason"] = json!("内存 PSI 已达到阈值");
        event["threshold"] = json!(self.pressure.config.threshold);
        event["trigger_some"] = json!(pressure);
        self.pressure.lease = Some(lease);
        self.pressure.message.clear();
        self.pressure.event(event);
    }
}

#[derive(Deserialize)]
struct Apply {
    key: Key,
    limits: Limits,
}

#[derive(Deserialize)]
struct Refresh {
    rows: Vec<Row>,
    #[serde(default)]
    rules: Vec<Rule>,
    memory_some: Option<f64>,
    sampled_at: Option<f64>,
}

#[derive(Deserialize)]
struct Configure {
    protected: Vec<i32>,
    config: GuardConfig,
    epoch: f64,
}

fn payload_as<T: DeserializeOwned>(payload: Value) -> Result<T, String> {
    serde_json::from_value(payload).map_err(|error| format!("无效的资源管控参数：{error}"))
}

pub(super) fn handle(
    action: &str,
    mut payload: Value,
    state: &mut ControlMonitor,
) -> Result<Value, String> {
    match action {
        "configure" => {
            let Configure {
                protected,
                config,
                epoch,
            } = payload_as(payload)?;
            if epoch <= 0.0 || (!state.groups.is_empty() && state.epoch != epoch) {
                return Err("无效的进程身份时间基准".into());
            }
            state.epoch = epoch;
            state.protected.extend(protected);
            state.configure_pressure(config)?;
            Ok(state.pressure.state())
        }
        "capabilities" => Ok(state.capabilities().json(state.root.as_deref())),
        "apply" => {
            let Apply { key, limits } = payload_as(payload)?;
            limits.validate()?;
            let native = state.manual_apply(key, &limits, None)?;
            Ok(json!({"native": native, "pressure_guard": state.pressure.state()}))
        }
        "clear" => {
            state.clear(payload_as(payload["key"].take())?, true)?;
            Ok(state.pressure.state())
        }
        "usage" => state.usage(payload_as(payload["key"].take())?),
        "refresh" | "rules" | "update_pressure" => {
            let Refresh {
                rows,
                rules,
                memory_some,
                sampled_at,
            } = payload_as(payload)?;
            for rule in &rules {
                rule.limits.validate()?;
            }
            let changes = if action == "update_pressure" {
                Vec::new()
            } else {
                state.rules(&rows, rules)
            };
            if action != "rules" {
                let sampled_at = sampled_at
                    .filter(|t| t.is_finite() && *t > 0.)
                    .unwrap_or_else(timestamp);
                if state.pressure.samples.len() == 120 {
                    state.pressure.samples.pop_front();
                }
                state.pressure.samples.push_back((sampled_at, memory_some));
                state.update_pressure(&rows, memory_some);
                state.sample_diagnostics();
            }
            Ok(json!({"changes": changes, "pressure_guard": state.pressure.state()}))
        }
        "pressure_state" => Ok(state.pressure.state()),
        "pressure_experiment_start" => {
            let phase = payload_as(payload["phase"].take())?;
            let key = payload_as(payload["foreground"].take())?;
            state.start_experiment(phase, key)
        }
        "pressure_experiment_cancel" => {
            state.pressure.diagnostics.cancel("已取消记录");
            Ok(state.pressure.state())
        }
        "restore_pressure" => {
            state.restore_pressure("手动恢复", true)?;
            Ok(state.pressure.state())
        }
        "shutdown" => {
            state.shutdown()?;
            Ok(Value::Null)
        }
        _ => Err("未知的资源管控动作".into()),
    }
}
