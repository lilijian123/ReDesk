//! A bounded, read-only snapshot of unlinked files still referenced by Linux file descriptors.
use procfs::process::Process;
use serde::Serialize;
use serde_json::Value;
use std::{collections::BTreeMap, fs, os::unix::fs::MetadataExt};

#[derive(Clone, Copy)]
struct Limits {
    processes: usize,
    fds: usize,
    files: usize,
}

const LIMITS: Limits = Limits {
    processes: 4096,
    fds: 65536,
    files: 512,
};

#[derive(Default, Serialize)]
struct Snapshot {
    scanned: usize,
    skipped: usize,
    limited: bool,
    allocated: u64,
    files: Vec<Unlinked>,
}

#[derive(Serialize)]
struct Unlinked {
    id: String,
    path: String,
    allocated: u64,
    logical: u64,
    holders: Vec<Holder>,
}

#[derive(Serialize)]
struct Holder {
    pid: i32,
    created: Option<f64>,
    name: String,
    fds: usize,
}

fn candidate(target: &str) -> bool {
    target.starts_with('/') && !target.starts_with("/memfd:") && target.ends_with(" (deleted)")
}

pub(super) fn report(payload: Value) -> Result<Value, String> {
    if !payload.as_object().is_some_and(|args| args.is_empty()) {
        return Err("无需指定进程或目录".into());
    }
    let mut skipped = 0;
    let pids = fs::read_dir("/proc")
        .map_err(|_| "无法读取 /proc")?
        .filter_map(|entry| match entry {
            Ok(entry) => entry.file_name().to_str()?.parse::<i32>().ok(),
            Err(_) => {
                skipped += 1;
                None
            }
        });
    let mut result = scan_processes(pids, LIMITS);
    result.skipped += skipped;
    serde_json::to_value(result).map_err(|error| error.to_string())
}

fn scan_processes(pids: impl IntoIterator<Item = i32>, limits: Limits) -> Snapshot {
    let mut snapshot = Snapshot::default();
    let mut seen = BTreeMap::<(u64, u64), Unlinked>::new();
    let mut remaining = limits.fds;
    let boot = procfs::boot_time_secs().ok();
    let frequency = procfs::ticks_per_second() as f64;
    for (index, pid) in pids.into_iter().enumerate() {
        if index >= limits.processes || remaining == 0 {
            snapshot.limited = true;
            break;
        }
        let Ok((process, stat)) = Process::new(pid).and_then(|p| p.stat().map(|s| (p, s))) else {
            snapshot.skipped += 1;
            continue;
        };
        let Ok(fds) = fs::read_dir(format!("/proc/{pid}/fd")) else {
            snapshot.skipped += 1;
            continue;
        };
        let mut local = BTreeMap::new();
        let mut incomplete = false;
        for entry in fds {
            if remaining == 0 {
                snapshot.limited = true;
                incomplete = true;
                break;
            }
            remaining -= 1;
            let Ok(entry) = entry else {
                incomplete = true;
                continue;
            };
            let fd = entry.path();
            let Ok(target) = fs::read_link(&fd) else {
                incomplete = true;
                continue;
            };
            let path = target.to_string_lossy();
            if !candidate(&path) {
                continue;
            }
            // A literal " (deleted)" suffix on a linked filename is not sufficient.
            // Recheck the descriptor after stat in case it was closed or recycled.
            let Ok(meta) = fs::metadata(&fd) else {
                incomplete = true;
                continue;
            };
            if !meta.is_file() || meta.nlink() != 0 {
                continue;
            }
            if fs::read_link(&fd).ok().as_ref() != Some(&target) {
                incomplete = true;
                continue;
            }
            let key = (meta.dev(), meta.ino());
            if local.len() >= limits.files && !local.contains_key(&key) {
                snapshot.limited = true;
                incomplete = true;
                break;
            }
            let row = local.entry(key).or_insert_with(|| {
                (
                    path.strip_suffix(" (deleted)").unwrap_or(&path).to_owned(),
                    meta,
                    0usize,
                )
            });
            row.2 += 1;
        }
        // Process retains an open proc directory. Never attribute reused-PID reads to its old owner.
        if process.stat().ok().map(|s| s.starttime) != Some(stat.starttime) {
            snapshot.skipped += 1;
            continue;
        }
        if incomplete {
            snapshot.skipped += 1;
        } else {
            snapshot.scanned += 1;
        }
        for (key, (path, meta, fds)) in local {
            if seen.len() >= limits.files && !seen.contains_key(&key) {
                snapshot.limited = true;
                break;
            }
            let file = seen.entry(key).or_insert_with(|| Unlinked {
                id: format!("{}:{}", key.0, key.1),
                path,
                allocated: meta.blocks().saturating_mul(512),
                logical: meta.size(),
                holders: vec![],
            });
            file.holders.push(Holder {
                pid,
                name: stat.comm.clone(),
                fds,
                created: boot.map(|epoch| epoch as f64 + stat.starttime as f64 / frequency),
            });
        }
        if snapshot.limited {
            break;
        }
    }
    snapshot.files = seen.into_values().collect();
    snapshot
        .files
        .sort_by_key(|file| std::cmp::Reverse(file.allocated));
    snapshot.allocated = snapshot
        .files
        .iter()
        .fold(0u64, |sum, f| sum.saturating_add(f.allocated));
    snapshot
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs::OpenOptions;
    use std::io::Write;
    use std::os::unix::net::UnixStream;

    #[test]
    fn live_unlinked_file_counts_allocated_blocks_once_until_last_close() {
        let path =
            std::env::temp_dir().join(format!("redesk-unlinked-{} (deleted)", std::process::id()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        let copy = file.try_clone().unwrap();
        let meta = file.metadata().unwrap();
        let key = format!("{}:{}", meta.dev(), meta.ino());
        let run = || {
            let data = scan_processes([std::process::id() as i32], LIMITS);
            data.files.into_iter().find(|f| f.id == key)
        };
        assert!(run().is_none());
        fs::remove_file(&path).unwrap();
        file.write_all(&[1; 4096]).unwrap();
        file.set_len(64 * 1024 * 1024).unwrap();
        file.sync_all().unwrap();
        let row = run().expect("deleted file held by two descriptors");
        assert_eq!(row.allocated, file.metadata().unwrap().blocks() * 512);
        assert_eq!(row.logical, 64 * 1024 * 1024);
        assert_eq!(row.holders.len(), 1);
        assert_eq!(row.holders[0].fds, 2);
        assert_eq!(row.holders[0].pid, std::process::id() as i32);
        assert!(row.holders[0].created.is_some());
        assert_eq!(row.path, path.to_string_lossy());
        drop(file);
        assert_eq!(run().unwrap().holders[0].fds, 1);
        drop(copy);
        assert!(run().is_none());
    }

    #[test]
    fn handles_missing_pids_budget_and_non_regular_descriptors() {
        let (_left, _right) = UnixStream::pair().unwrap();
        let missing = scan_processes([i32::MAX], LIMITS);
        assert_eq!(missing.skipped, 1);
        let limited = scan_processes([std::process::id() as i32], Limits { fds: 0, ..LIMITS });
        assert!(limited.limited);
        assert!(limited.files.is_empty());
        assert!(!candidate("/memfd:test (deleted)"));
        assert!(!candidate("socket:[998]"));
        assert!(!candidate("/tmp/normal"));
        assert!(candidate("/tmp/a (deleted)"));
        assert!(report(json!({"pid": 1})).is_err());
    }
}
