use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::{File, OpenOptions},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::Path,
};

const MAX_FILES: usize = 4096;

#[derive(Deserialize)]
struct Candidate {
    path: String,
    device: u64,
    inode: u64,
    bytes: u64,
    changed_ns: i64,
}

#[derive(Default, Serialize)]
struct Estimate {
    allocated_bytes: u64,
    possible_reclaim_bytes: u64,
    remaining_links_bytes: u64,
    uncertain_bytes: u64,
    unverified_paths: u64,
    truncated: bool,
}

#[derive(Debug)]
struct Inode {
    links: u64,
    selected: u64,
    blocks: u64,
    supported: bool,
}

fn supported_fs(file: &File) -> bool {
    let mut stat = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // The file is pinned with O_PATH; no content is read.
    let ok = unsafe { libc::fstatfs(file.as_raw_fd(), stat.as_mut_ptr()) == 0 };
    // The ext2/3/4 family has no reflink allocation sharing. Other filesystems
    // still report allocation, but not an estimated reclaim amount.
    ok && unsafe { stat.assume_init().f_type == 0xEF53 }
}

fn measure(candidates: &[Candidate], total: u64) -> Estimate {
    let mut result = Estimate {
        truncated: total > candidates.len() as u64,
        unverified_paths: total.saturating_sub(candidates.len() as u64),
        ..Estimate::default()
    };
    let mut files = HashMap::<(u64, u64), Inode>::new();
    let mut paths = HashSet::new();
    for record in candidates {
        let path = Path::new(&record.path);
        let Ok(file) = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
            .open(path)
        else {
            result.unverified_paths += 1;
            continue;
        };
        let Ok(stat) = file.metadata() else {
            result.unverified_paths += 1;
            continue;
        };
        let ctime = stat
            .ctime()
            .checked_mul(1_000_000_000)
            .and_then(|seconds| seconds.checked_add(stat.ctime_nsec()));
        if !stat.is_file()
            || (stat.dev(), stat.ino(), stat.len()) != (record.device, record.inode, record.bytes)
            || ctime != Some(record.changed_ns)
            || !paths.insert(path)
        {
            result.unverified_paths += 1;
            continue;
        }
        let entry = files
            .entry((stat.dev(), stat.ino()))
            .or_insert_with(|| Inode {
                links: stat.nlink(),
                selected: 0,
                blocks: stat.blocks().saturating_mul(512),
                supported: supported_fs(&file),
            });
        if entry.links != stat.nlink() || entry.blocks != stat.blocks().saturating_mul(512) {
            entry.supported = false;
        }
        entry.selected += 1;
    }
    for entry in files.values() {
        result.allocated_bytes = result.allocated_bytes.saturating_add(entry.blocks);
        if entry.selected < entry.links {
            result.remaining_links_bytes =
                result.remaining_links_bytes.saturating_add(entry.blocks);
        } else if entry.supported && entry.selected == entry.links && entry.links != 0 {
            result.possible_reclaim_bytes =
                result.possible_reclaim_bytes.saturating_add(entry.blocks);
        } else {
            result.uncertain_bytes = result.uncertain_bytes.saturating_add(entry.blocks);
        }
    }
    result
}

pub(super) fn decorate(mut preview: Value) -> Result<Value, String> {
    let inputs = preview
        .as_object_mut()
        .ok_or("清理预览不可用")?
        .remove("_estimate_inputs");
    if let Some(candidates) =
        inputs.and_then(|value| serde_json::from_value::<Vec<Candidate>>(value).ok())
    {
        if candidates.len() <= MAX_FILES {
            let total = preview["count"].as_u64().unwrap_or(candidates.len() as u64);
            preview["space_estimate"] = json!(measure(&candidates, total));
        }
    }
    Ok(preview)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::{Seek, SeekFrom, Write};

    fn candidate(path: &Path) -> Candidate {
        let stat = path.symlink_metadata().unwrap();
        Candidate {
            path: path.to_str().unwrap().into(),
            device: stat.dev(),
            inode: stat.ino(),
            bytes: stat.len(),
            changed_ns: stat.ctime() * 1_000_000_000 + stat.ctime_nsec(),
        }
    }

    #[test]
    fn sparse_file_and_hard_links_use_allocation_once_and_do_not_promise_unverified_paths() {
        let base =
            std::env::temp_dir().join(format!("redesk-space-estimate-{}", std::process::id()));
        fs::create_dir(&base).unwrap();
        struct Remove(std::path::PathBuf);
        impl Drop for Remove {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _remove = Remove(base.clone());
        let path = base.join("sparse");
        let link = base.join("other");
        let mut file = File::create(&path).unwrap();
        file.seek(SeekFrom::Start(2 * 1024 * 1024)).unwrap();
        file.write_all(b"occupied").unwrap();
        file.sync_all().unwrap();
        drop(file);
        fs::hard_link(&path, &link).unwrap();
        let blocks = path.metadata().unwrap().blocks() * 512;
        let a = measure(&[candidate(&path)], 1);
        assert_eq!(a.allocated_bytes, blocks);
        assert!(blocks < path.metadata().unwrap().len());
        assert_eq!(
            (a.possible_reclaim_bytes, a.remaining_links_bytes),
            (0, blocks)
        );
        let both = measure(&[candidate(&path), candidate(&link)], 2);
        assert_eq!(both.allocated_bytes, blocks);
        assert_eq!(both.remaining_links_bytes, 0);
        assert_eq!(both.possible_reclaim_bytes + both.uncertain_bytes, blocks);
        let mut stale = candidate(&path);
        stale.changed_ns -= 1;
        let changed = measure(&[stale], 4);
        assert!(changed.truncated);
        assert_eq!((changed.unverified_paths, changed.allocated_bytes), (4, 0));
    }
}
