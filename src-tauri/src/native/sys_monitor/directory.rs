use notify::{
    event::{AccessKind, AccessMode, ModifyKind, RenameMode},
    Config, Event, EventKind, RecursiveMode, Watcher,
};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    ffi::OsString,
    os::unix::{ffi::OsStringExt, fs::MetadataExt},
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    thread,
};

const WINDOW_SECONDS: f64 = 60.0;
const THRESHOLD_BYTES: i128 = 500 * 1024 * 1024;

#[derive(PartialEq)]
enum Coverage {
    Starting,
    Clean,
    Dirty,
    Lost,
}

struct DirectoryWatch {
    coverage: Arc<Mutex<Coverage>>,
    root: PathBuf,
    // None requires a fresh baseline (startup, lost coverage or a large burst).
    pending: Arc<Mutex<Option<HashSet<PathBuf>>>>,
    _stop: mpsc::Sender<()>,
}

impl DirectoryWatch {
    fn start(path: PathBuf) -> Self {
        let coverage = Arc::new(Mutex::new(Coverage::Starting));
        let status = Arc::clone(&coverage);
        let root = path.clone();
        let pending = Arc::new(Mutex::new(None::<HashSet<PathBuf>>));
        let changes = pending.clone();
        let (stop, closed) = mpsc::channel();
        thread::spawn(move || {
            let callback_status = Arc::clone(&status);
            let event_root = path.clone();
            let watcher = notify::RecommendedWatcher::new(
                move |result: notify::Result<Event>| {
                    let mut coverage = callback_status.lock().unwrap();
                    match result {
                        Err(_) => *coverage = Coverage::Lost,
                        Ok(event)
                            if event.need_rescan()
                                || (event.paths.contains(&event_root)
                                    && matches!(
                                        event.kind,
                                        EventKind::Remove(_)
                                            | EventKind::Modify(ModifyKind::Name(RenameMode::From))
                                    )) =>
                        {
                            *coverage = Coverage::Lost;
                        }
                        Ok(event)
                            if matches!(*coverage, Coverage::Dirty | Coverage::Clean)
                                && matches!(
                                    event.kind,
                                    EventKind::Create(_)
                                        | EventKind::Modify(_)
                                        | EventKind::Remove(_)
                                        | EventKind::Access(AccessKind::Close(AccessMode::Write))
                                ) =>
                        {
                            *coverage = Coverage::Dirty;
                            let mut pending = changes.lock().unwrap();
                            if let Some(paths) = pending.as_mut() {
                                if event.paths.is_empty() || paths.len() + event.paths.len() > 4096
                                {
                                    *pending = None;
                                } else {
                                    paths.extend(event.paths);
                                }
                            }
                        }
                        _ => {}
                    }
                },
                Config::default().with_follow_symlinks(false),
            );
            if let Ok(mut watcher) = watcher {
                if path
                    .symlink_metadata()
                    .is_ok_and(|metadata| metadata.is_dir())
                    && watcher.watch(&path, RecursiveMode::Recursive).is_ok()
                {
                    {
                        let mut coverage = status.lock().unwrap();
                        if *coverage == Coverage::Starting {
                            *coverage = Coverage::Dirty;
                        }
                    }
                    let _ = closed.recv();
                    return;
                }
            }
            *status.lock().unwrap() = Coverage::Lost;
        });
        Self {
            root,
            pending,
            coverage,
            _stop: stop,
        }
    }

    fn patch(&self, growth: Option<&Growth>) -> Option<Value> {
        let events = self.pending.lock().unwrap().replace(HashSet::new())?;
        let growth = growth?;
        let (_, _, mut total) = growth.anchor?;
        if events.is_empty() || self.root.canonicalize().ok()? != self.root {
            return None;
        }
        let dev = self.root.symlink_metadata().ok()?.dev();
        let mut rows = Vec::new();
        let mut removed = Vec::new();
        for path in events {
            let relative = path.strip_prefix(&self.root).ok()?.to_str()?;
            // Structural changes can affect descendants and build classification.
            if relative.is_empty()
                || matches!(
                    path.file_name()?.to_str()?,
                    "Cargo.toml" | "package.json" | "pom.xml"
                )
            {
                return None;
            }
            let parent = path.parent()?;
            if parent.canonicalize().ok()? != parent || parent.symlink_metadata().ok()?.dev() != dev
            {
                return None;
            }
            let encoded: String = relative
                .as_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            let old = growth.files.get(&encoded);
            total = total.checked_sub(old.map_or(0, |f| f[2]))?;
            match path.symlink_metadata() {
                Ok(meta) if meta.is_file() && meta.nlink() == 1 && meta.dev() == dev => {
                    total = total.checked_add(meta.size())?;
                    rows.push(json!([
                        relative,
                        meta.size(),
                        meta.mtime() as i128 * 1_000_000_000 + meta.mtime_nsec() as i128,
                        meta.dev(),
                        meta.ino(),
                        meta.ctime() as i128 * 1_000_000_000 + meta.ctime_nsec() as i128
                    ]));
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound && old.is_some() => {
                    removed.push(relative.to_owned())
                }
                _ => return None,
            }
        }
        Some(json!({"rows":rows,"removed":removed,"total":total}))
    }

    fn changed(&self) -> Option<bool> {
        let mut coverage = self.coverage.lock().unwrap();
        match *coverage {
            Coverage::Starting | Coverage::Lost => None,
            Coverage::Clean => Some(false),
            Coverage::Dirty => {
                *coverage = Coverage::Clean;
                Some(true)
            }
        }
    }
}

#[derive(Deserialize)]
struct WatchStart {
    id: String,
    path: Vec<u8>,
}

type ProcessKey = (u32, f64);

#[derive(Deserialize)]
struct Write {
    key: ProcessKey,
    name: String,
    stamp: f64,
    seen: f64,
}

struct Writer<'a> {
    key: ProcessKey,
    name: &'a str,
    count: usize,
    stamp: f64,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Key(u32, u64);

#[derive(Deserialize)]
struct Quiet {
    id: String,
    now: f64,
    timestamp: f64,
}

#[derive(Deserialize)]
struct Writers {
    cutoff: f64,
    writes: Vec<Write>,
}

#[derive(Deserialize)]
struct Observe {
    id: String,
    now: f64,
    timestamp: f64,
    total: u64,
    complete: bool,
    files: Vec<(String, Identity)>,
    #[serde(default)]
    removed: Option<Vec<String>>,
}

type Identity = [u64; 3]; // device, inode, size

struct Change {
    start: f64,
    wall: f64,
    bytes: i128,
    candidates: Vec<Candidate>,
}

struct Candidate {
    path: String,
    identity: Identity,
    increase: u64,
    before: u64,
    added: bool,
}

#[derive(Default)]
struct Growth {
    anchor: Option<(f64, f64, u64)>,
    files: HashMap<String, Identity>,
    changes: VecDeque<Change>,
}

impl Growth {
    fn observe(&mut self, observation: Observe) -> Value {
        let Observe {
            now,
            timestamp,
            total,
            files,
            removed,
            ..
        } = observation;
        let anchor = self.anchor.replace((now, timestamp, total));
        let previous = if let Some(removed) = removed {
            for path in removed {
                self.files.remove(&path);
            }
            files
                .iter()
                .filter_map(|(path, identity)| {
                    self.files
                        .insert(path.clone(), *identity)
                        .map(|old| (path.clone(), old))
                })
                .collect()
        } else {
            std::mem::replace(&mut self.files, files.iter().cloned().collect())
        };
        let Some((start, wall, before)) = anchor else {
            return Value::Null;
        };
        let cutoff = now - WINDOW_SECONDS;
        while self
            .changes
            .front()
            .is_some_and(|change| change.start < cutoff)
        {
            self.changes.pop_front();
        }
        if start < cutoff {
            return Value::Null;
        }
        let bytes = i128::from(total) - i128::from(before);
        if bytes != 0 {
            let mut candidates: Vec<Candidate> = Vec::new();
            if bytes > 0 {
                for (path, identity) in files {
                    let old = previous.get(&path);
                    let before = old.map_or(0, |entry| entry[2]);
                    if identity[2] <= before {
                        continue;
                    }
                    let increase = identity[2] - before;
                    let index = candidates.partition_point(|entry| entry.increase >= increase);
                    if index < 16 {
                        candidates.insert(
                            index,
                            Candidate {
                                path,
                                identity,
                                increase,
                                before,
                                added: old.is_none(),
                            },
                        );
                        candidates.truncate(16);
                    }
                }
            }
            self.changes.push_back(Change {
                start,
                wall,
                bytes,
                candidates,
            });
        }

        let (mut growth, mut minimum, mut drop) = (0, 0, 0);
        for (index, change) in self.changes.iter().enumerate() {
            growth += change.bytes;
            if growth < minimum {
                minimum = growth;
                drop = index + 1;
            }
        }
        self.changes.drain(..drop);
        growth -= minimum;
        if growth < THRESHOLD_BYTES {
            return Value::Null;
        }

        let mut leaders = Vec::new();
        let mut paths = HashSet::new();
        for change in &self.changes {
            for candidate in &change.candidates {
                let Some(active) = self.files.get(&candidate.path) else {
                    continue;
                };
                if active[..2] == candidate.identity[..2] && paths.insert(&candidate.path) {
                    leaders.push((
                        &candidate.path,
                        active[2].saturating_sub(candidate.before),
                        candidate.added,
                    ));
                }
            }
        }
        leaders.sort_by(|a, b| b.1.cmp(&a.1));
        let files: Vec<_> = leaders
            .into_iter()
            .take(8)
            .filter(|entry| entry.1 > 0)
            .collect();
        let first = self.changes.front().unwrap();
        let event = json!({
            "growth_bytes": growth as u64,
            "started_at": first.wall, "_start": first.start, "_end": now,
            "files": files,
        });
        self.changes.clear();
        event
    }
}

#[derive(Default)]
pub(super) struct DirectoryMonitor {
    watches: HashMap<String, DirectoryWatch>,
    growth: HashMap<String, Growth>,
}

fn decode<T: DeserializeOwned>(payload: Value) -> Result<T, String> {
    serde_json::from_value(payload).map_err(|error| error.to_string())
}

pub(super) fn handle(
    action: &str,
    payload: Value,
    state: &mut DirectoryMonitor,
) -> Result<Value, String> {
    match action {
        "watch_start" => {
            let WatchStart { id, path } = decode(payload)?;
            let path = PathBuf::from(OsString::from_vec(path));
            state.watches.insert(id, DirectoryWatch::start(path));
        }
        "watch_changed" => {
            return Ok(json!(state
                .watches
                .get(id(&payload)?)
                .and_then(DirectoryWatch::changed)));
        }
        "watch_patch" => {
            let id = id(&payload)?;
            let watch = state.watches.get(id).ok_or("目录监听已失效")?;
            return Ok(watch.patch(state.growth.get(id)).unwrap_or(Value::Null));
        }
        "watch_stop" => {
            state.watches.remove(id(&payload)?);
        }
        "writers" => {
            let Writers { cutoff, writes } = decode(payload)?;
            let mut grouped = HashMap::new();
            for write in writes.iter().filter(|write| write.seen > cutoff) {
                let (pid, created) = write.key;
                let writer = grouped
                    .entry(Key(pid, created.to_bits()))
                    .or_insert(Writer {
                        key: write.key,
                        name: &write.name,
                        count: 0,
                        stamp: write.stamp,
                    });
                writer.count += 1;
                writer.stamp = writer.stamp.max(write.stamp);
            }
            let mut ranked: Vec<_> = grouped.into_values().collect();
            ranked.sort_by(|a, b| {
                b.count
                    .cmp(&a.count)
                    .then_with(|| b.stamp.total_cmp(&a.stamp))
                    .then_with(|| a.key.0.cmp(&b.key.0))
                    .then_with(|| a.key.1.total_cmp(&b.key.1))
            });
            return Ok(Value::Array(
                ranked
                    .iter()
                    .take(3)
                    .map(|writer| {
                        json!({
                            "key": writer.key, "name": writer.name, "path_count": writer.count,
                            "last_write_at": writer.stamp,
                        })
                    })
                    .collect(),
            ));
        }
        "observe" => {
            let observation: Observe = decode(payload)?;
            if !observation.complete {
                state.growth.remove(&observation.id);
            } else {
                return Ok(state
                    .growth
                    .entry(observation.id.clone())
                    .or_default()
                    .observe(observation));
            }
        }
        "quiet" => {
            let Quiet { id, now, timestamp } = decode(payload)?;
            if let Some(Some((start, wall, _))) =
                state.growth.get_mut(&id).map(|growth| &mut growth.anchor)
            {
                *start = now;
                *wall = timestamp;
            }
        }
        "forget" => {
            let id = id(&payload)?;
            state.growth.remove(id);
        }
        _ => return Err("不支持的目录监测操作".into()),
    }
    Ok(Value::Null)
}

fn id(payload: &Value) -> Result<&str, String> {
    payload["id"]
        .as_str()
        .ok_or_else(|| "缺少监测目录 ID".into())
}
