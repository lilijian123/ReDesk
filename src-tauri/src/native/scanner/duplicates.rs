use blake2::{digest::consts::U32, Blake2b, Digest};
use rayon::prelude::*;
use serde_json::{json, Value};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::fs::{self, Metadata, OpenOptions};
use std::hash::Hash;
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};

const SAMPLE_BYTES: usize = 16 * 1024;
const SMALL_FULL_BYTES: u64 = 64 * 1024;

type FileInput = (PathBuf, PathBuf, u64, i128, u64, u64, i128, String);
type DigestBytes = [u8; 32];

#[derive(Clone, Copy, PartialEq, Eq)]
struct Fingerprint {
    size: u64,
    modified_ns: i128,
    device: u64,
    inode: u64,
    ctime_ns: i128,
}

impl Fingerprint {
    fn from_metadata(metadata: &Metadata) -> Self {
        Self {
            size: metadata.len(),
            modified_ns: i128::from(metadata.mtime()) * 1_000_000_000
                + i128::from(metadata.mtime_nsec()),
            device: metadata.dev(),
            inode: metadata.ino(),
            ctime_ns: i128::from(metadata.ctime()) * 1_000_000_000
                + i128::from(metadata.ctime_nsec()),
        }
    }

    fn identity(self) -> (u64, u64) {
        (self.device, self.inode)
    }
}

struct Record {
    path: PathBuf,
    relative: PathBuf,
    fingerprint: Fingerprint,
    order: String,
}

fn checked_path(path: &Path, expected: Fingerprint, parents: bool) -> Result<Fingerprint, String> {
    if parents {
        if let Some(parent) = path.parent() {
            let ancestors: Vec<_> = parent.ancestors().collect();
            for ancestor in ancestors.into_iter().rev() {
                if fs::symlink_metadata(ancestor)
                    .map_err(|error| error.to_string())?
                    .is_symlink()
                {
                    return Err(format!("不处理符号链接或重解析点：{}", ancestor.display()));
                }
            }
        }
    }
    let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("不读取链接或特殊文件".into());
    }
    let live = Fingerprint::from_metadata(&metadata);
    if live.size != expected.size
        || live.modified_ns != expected.modified_ns
        || live.ctime_ns != expected.ctime_ns
        || (expected.inode != 0 && live != expected)
    {
        return Err("文件已变化，请重新扫描".into());
    }
    if live.inode == 0 {
        return Err("无法确认文件身份".into());
    }
    Ok(live)
}

fn file_digest(
    path: &Path,
    expected: Fingerprint,
    sample: bool,
    buffer: &mut Vec<u8>,
) -> Result<(DigestBytes, Fingerprint), String> {
    let live = checked_path(path, expected, true)?;
    let mut stream = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|error| error.to_string())?;
    if Fingerprint::from_metadata(&stream.metadata().map_err(|error| error.to_string())?) != live {
        return Err("文件身份在打开时发生变化".into());
    }

    let mut digest = Blake2b::<U32>::new();
    if sample && live.size > SMALL_FULL_BYTES {
        buffer.resize(SAMPLE_BYTES, 0);
        let tail = live.size - SAMPLE_BYTES as u64;
        for offset in [0, tail / 2, tail] {
            stream
                .seek(SeekFrom::Start(offset))
                .map_err(|error| error.to_string())?;
            stream
                .read_exact(buffer)
                .map_err(|error| error.to_string())?;
            digest.update(&*buffer);
        }
    } else {
        buffer.resize((live.size.min(1024 * 1024)) as usize, 0);
        loop {
            let read = stream.read(buffer).map_err(|error| error.to_string())?;
            if read == 0 {
                break;
            }
            digest.update(&buffer[..read]);
        }
    }

    if Fingerprint::from_metadata(&stream.metadata().map_err(|error| error.to_string())?) != live {
        return Err("文件在读取过程中发生变化".into());
    }
    checked_path(path, live, false)?;
    Ok((digest.finalize().into(), live))
}

// Match Python's insertion order even when several groups have equal sort keys.
fn grouped<K: Eq + Hash, T>(items: impl IntoIterator<Item = (K, T)>) -> Vec<Vec<T>> {
    let mut positions = HashMap::new();
    let mut groups: Vec<Vec<T>> = Vec::new();
    for (key, item) in items {
        let index = *positions.entry(key).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[index].push(item);
    }
    groups
}

pub(super) fn duplicates(
    mut options: Value,
    mut progress: impl FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let minimum = options["minimum"]
        .as_u64()
        .filter(|size| *size > 0)
        .ok_or("最小文件大小必须大于0")?;
    let workers = options["workers"]
        .as_u64()
        .filter(|count| (1..=4).contains(count))
        .ok_or("内容比对并发数应为1至4")? as usize;
    let input: Vec<FileInput> = serde_json::from_value(options["files"].take())
        .map_err(|error| format!("无效的文件快照：{error}"))?;
    let mut files = Vec::with_capacity(input.len());
    for (path, relative, size, modified_ns, device, inode, ctime_ns, order) in input {
        if !path.is_absolute()
            || relative.as_os_str().is_empty()
            || !relative
                .components()
                .all(|part| matches!(part, Component::Normal(_)))
            || !path.ends_with(&relative)
            || path.components().any(|part| part == Component::ParentDir)
        {
            return Err("文件路径与快照不一致".into());
        }
        files.push(Record {
            path,
            relative,
            fingerprint: Fingerprint {
                size,
                modified_ns,
                device,
                inode,
                ctime_ns,
            },
            order,
        });
    }

    let sizes = grouped(
        files
            .iter()
            .enumerate()
            .filter(|(_, file)| file.fingerprint.size >= minimum)
            .map(|(index, file)| (file.fingerprint.size, index)),
    );
    let mut hardlinks = 0;
    let mut candidates = Vec::new();
    for mut group in sizes.into_iter().filter(|group| group.len() > 1) {
        group.sort_by(|a, b| files[*a].order.cmp(&files[*b].order));
        let mut identities = HashSet::new();
        group.retain(|&index| {
            let fp = files[index].fingerprint;
            let keep = fp.device == 0 || fp.inode == 0 || identities.insert(fp.identity());
            hardlinks += usize::from(!keep);
            keep
        });
        if group.len() > 1 {
            candidates.extend(
                group
                    .into_iter()
                    .map(|index| (index, files[index].fingerprint)),
            );
        }
    }
    candidates.sort_by(|a, b| files[a.0].order.cmp(&files[b.0].order));

    let workers = workers
        .min(std::thread::available_parallelism().map_or(1, usize::from))
        .min(candidates.len().max(1));
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(workers)
        .build()
        .map_err(|error| error.to_string())?;
    let mut skipped = 0;
    let mut errors = Vec::new();
    let mut note_error = |index: usize, error: String| {
        skipped += 1;
        if errors.len() < 8 {
            errors.push(format!("{}：{error}", files[index].relative.display()));
        }
    };
    let mut hash_files = |records: &[(usize, Fingerprint)], sample: bool, stage: &str| {
        let total = records.len();
        progress(json!({"stage": stage, "done": 0, "total": total}))?;
        let mut hashed = Vec::new();
        let mut done = 0;
        for batch in records.chunks(workers * 2) {
            let results: Vec<_> = pool.install(|| {
                batch
                    .par_iter()
                    .map_init(Vec::new, |buffer, &(index, fp)| {
                        (index, file_digest(&files[index].path, fp, sample, buffer))
                    })
                    .collect()
            });
            for (index, result) in results {
                match result {
                    Ok((digest, live)) => hashed.push(((live.size, digest), (index, live))),
                    Err(error) => note_error(index, error),
                }
                if done % 16 == 0 || done + 1 == total {
                    progress(json!({"stage": stage, "done": done + 1, "total": total}))?;
                }
                done += 1;
            }
        }
        Ok::<_, String>(hashed)
    };

    let mut sampled = hash_files(&candidates, true, "筛选内容指纹")?;
    let mut seen = HashSet::new();
    sampled.retain(|(_, (_, live))| {
        let keep = seen.insert(live.identity());
        hardlinks += usize::from(!keep);
        keep
    });
    let checked = sampled.len();
    let (small, large): (Vec<_>, Vec<_>) = sampled
        .into_iter()
        .partition(|((size, _), _)| *size <= SMALL_FULL_BYTES);
    let verification: Vec<_> = grouped(large)
        .into_iter()
        .filter(|group| group.len() > 1)
        .flatten()
        .collect();
    let full = hash_files(&verification, false, "完整内容校验")?;

    let mut groups = Vec::new();
    for group in grouped(small.into_iter().chain(full))
        .into_iter()
        .filter(|group| group.len() > 1)
    {
        let mut valid = Vec::new();
        for (index, fingerprint) in group {
            match checked_path(&files[index].path, fingerprint, true) {
                Ok(_) => valid.push(index),
                Err(error) => note_error(index, error),
            }
        }
        if valid.len() > 1 {
            valid.sort_by(|a, b| files[*a].order.cmp(&files[*b].order));
            groups.push(valid);
        }
    }
    groups.sort_by_key(|group| {
        let first = &files[group[0]];
        (
            Reverse(u128::from(first.fingerprint.size) * (group.len() - 1) as u128),
            first.relative.as_os_str(),
        )
    });
    Ok(
        json!({"groups": groups, "hardlinks": hardlinks, "skipped": skipped,
              "checked": checked, "errors": errors}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{create_dir, hard_link, remove_dir_all, remove_file, write};
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn verifies_large_samples_and_excludes_hardlinks_and_replaced_paths() {
        let root = std::env::temp_dir().join(format!(
            "redesk-duplicates-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        create_dir(&root).unwrap();
        let large = vec![b'x'; 128 * 1024];
        write(root.join("a"), &large).unwrap();
        write(root.join("b"), &large).unwrap();
        hard_link(root.join("a"), root.join("c")).unwrap();
        let mut different = large.clone();
        different[32 * 1024] = b'y';
        write(root.join("d"), &different).unwrap();
        write(root.join("e"), b"small").unwrap();
        write(root.join("f"), b"small").unwrap();
        write(root.join("g"), b"small").unwrap();
        let files: Vec<_> = ["f", "g", "c", "d", "b", "a", "e"]
            .iter()
            .map(|name| {
                let path = root.join(name);
                let meta = path.metadata().unwrap();
                json!([
                    path,
                    name,
                    meta.len(),
                    meta.mtime() * 1_000_000_000 + meta.mtime_nsec(),
                    meta.dev(),
                    meta.ino(),
                    meta.ctime() * 1_000_000_000 + meta.ctime_nsec(),
                    path.to_str().unwrap().to_lowercase()
                ])
            })
            .collect();
        let mut events = Vec::new();
        let result = duplicates(
            json!({"files": files, "minimum": 1, "workers": 2}),
            |event| {
                if event == json!({"stage": "完整内容校验", "done": 3, "total": 3}) {
                    remove_file(root.join("g")).unwrap();
                    std::os::unix::fs::symlink(root.join("f"), root.join("g")).unwrap();
                }
                events.push(event);
                Ok(())
            },
        );
        remove_dir_all(root).unwrap();
        let result = result.unwrap();
        assert_eq!(result["groups"], json!([[5, 4], [6, 0]]));
        assert_eq!(result["hardlinks"], 1);
        assert_eq!(result["checked"], 6);
        assert_eq!(result["skipped"], 1);
        assert!(result["errors"][0].as_str().unwrap().starts_with("g："));
        assert_eq!(
            events[0],
            json!({"stage": "筛选内容指纹", "done": 0, "total": 6})
        );
        assert_eq!(
            events[3],
            json!({"stage": "完整内容校验", "done": 0, "total": 3})
        );
    }
}
