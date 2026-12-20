use std::collections::HashSet;
use std::fs::{self, Metadata};
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use jwalk::{Parallelism, WalkDirGeneric};
use serde_json::{json, Value};

fn absolute_path(value: &Value) -> Result<PathBuf, String> {
    let path = Path::new(value.as_str().ok_or("扫描路径必须是字符串")?);
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err("扫描路径必须是规范的绝对路径".into());
    }
    Ok(path.into())
}

pub(super) type Row = (String, u64, i128, u64, u64, i128);

pub(super) fn scan(
    options: Value,
    mut progress: impl FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let root = absolute_path(&options["root"])?;
    let paths = |key| -> Result<HashSet<PathBuf>, String> {
        options[key]
            .as_array()
            .ok_or("扫描路径列表必须是数组")?
            .iter()
            .map(absolute_path)
            .collect()
    };
    let exclusions = paths("exclusions")?;
    let ignored_files = if options["ignored_files"].is_null() {
        HashSet::new()
    } else {
        paths("ignored_files")?
    };
    let virtual_paths = paths("virtual_paths")?;
    let minimum = options["minimum"].as_u64().ok_or("最小文件大小无效")?;
    let limit = match &options["limit"] {
        Value::Null => None,
        value => Some(
            value
                .as_u64()
                .filter(|&limit| limit > 0)
                .ok_or("扫描数量限制必须大于0")?,
        ),
    };
    let cancel_path = match &options["cancel_path"] {
        Value::Null => None,
        value => Some(absolute_path(value)?),
    };
    let is_cancelled = || cancel_path.as_ref().is_some_and(|path| path.exists());

    if virtual_paths.iter().any(|path| root.starts_with(path)) {
        return Err("不扫描虚拟文件系统".into());
    }
    let root_info =
        fs::symlink_metadata(&root).map_err(|error| format!("无法读取所选目录：{error}"))?;
    if !root_info.is_dir() {
        return Err("请选择一个可访问的目录".into());
    }
    for path in root.ancestors().skip(1) {
        let info =
            fs::symlink_metadata(path).map_err(|error| format!("无法读取所选目录：{error}"))?;
        if info.file_type().is_symlink() {
            return Err(format!("不处理符号链接或重解析点：{}", path.display()));
        }
    }

    let root_device = root_info.dev();
    let started = Instant::now();
    let mut last_check = started;
    let mut last_report = started;
    let mut files = Vec::new();
    let mut directories = Vec::new();
    let mut skipped = 0;
    let mut errors = Vec::new();
    let mut truncated = false;

    let mut report = |stage, files, directories, skipped| {
        progress(json!({
            "stage": stage, "files": files, "directories": directories,
            "elapsed": started.elapsed().as_secs_f64(), "backend": "rust", "skipped": skipped,
        }))
    };
    report("扫描目录", 0, 0, 0)?;
    let mut cancelled = is_cancelled();

    if !cancelled {
        type EntryState = ((), Option<io::Result<Metadata>>);
        let entries = WalkDirGeneric::<EntryState>::new(&root)
            .skip_hidden(false)
            .follow_links(false)
            .parallelism(Parallelism::RayonNewPool(3))
            .process_read_dir(move |depth, _, _, children| {
                if depth.is_none() {
                    return;
                }
                children.retain_mut(|item| {
                    let Ok(entry) = item else { return true };
                    let path = entry.path();
                    if exclusions.contains(&path) {
                        return false;
                    }
                    let info = fs::symlink_metadata(&path);
                    // jwalk schedules descendants after this callback, so prune them here.
                    if !info.as_ref().is_ok_and(|info| {
                        info.is_dir() && info.dev() == root_device && !virtual_paths.contains(&path)
                    }) {
                        entry.read_children_path = None;
                    }
                    entry.client_state = Some(info);
                    true
                });
            })
            .try_into_iter()
            .map_err(|error| error.to_string())?;

        let mut record_error = |error| {
            if errors.len() < 100 {
                errors.push(error);
            }
        };
        for item in entries {
            let now = Instant::now();
            if now.duration_since(last_check) >= Duration::from_millis(100) {
                last_check = now;
                if is_cancelled() {
                    cancelled = true;
                    break;
                }
            }
            if now.duration_since(last_report) >= Duration::from_millis(250) {
                report("扫描目录", files.len(), directories.len(), skipped)?;
                last_report = now;
            }

            let entry = match item {
                Ok(entry) => entry,
                Err(error) => {
                    if error.depth() == 0 {
                        return Err(format!("无法读取所选目录：{error}"));
                    }
                    skipped += 1;
                    record_error(error.to_string());
                    continue;
                }
            };
            let Some(info) = entry.client_state.as_ref() else {
                if let Some(error) = entry.read_children_error.as_ref() {
                    return Err(format!("无法读取所选目录：{error}"));
                }
                continue;
            };
            let path = entry.path();
            let relative = path
                .strip_prefix(&root)
                .expect("jwalk entry is under its root")
                .to_str()
                .ok_or("__redesk_non_utf8_path__")?;
            if let Some(error) = entry.read_children_error.as_ref() {
                skipped += 1;
                record_error(error.to_string());
                continue;
            }
            match info {
                Ok(info) if info.is_dir() && entry.read_children_path.is_some() => {
                    directories.push(relative.to_owned());
                }
                Ok(info) if info.is_file() => {
                    if info.size() < minimum || ignored_files.contains(&path) {
                        continue;
                    }
                    if limit.is_some_and(|limit| files.len() as u64 >= limit) {
                        truncated = true;
                        break;
                    }
                    files.push((
                        relative.to_owned(),
                        info.size(),
                        i128::from(info.mtime()) * 1_000_000_000 + i128::from(info.mtime_nsec()),
                        info.dev(),
                        info.ino(),
                        i128::from(info.ctime()) * 1_000_000_000 + i128::from(info.ctime_nsec()),
                    ));
                }
                Ok(_) => skipped += 1,
                Err(error) => {
                    skipped += 1;
                    record_error(format!("{}: {error}", path.display()));
                }
            }
        }
    }

    let mut snapshot = json!({
        "directories": directories, "skipped": skipped, "errors": errors, "truncated": truncated,
    });
    if !options["policy"].is_null() && !cancelled && !is_cancelled() {
        report("分类与索引", files.len(), directories.len(), skipped)?;
        snapshot["index"] = super::classify::index(options["policy"].clone(), &files)?;
    }
    snapshot["files"] = serde_json::to_value(&files).map_err(|error| error.to_string())?;
    report("扫描完成", files.len(), directories.len(), skipped)?;
    snapshot["cancelled"] = json!(cancelled || is_cancelled());
    Ok(snapshot)
}
