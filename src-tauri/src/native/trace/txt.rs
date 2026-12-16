use super::{devices, number, pid, string, RecordReader};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, BufWriter, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

fn check_source(file: &File, source: &Value) -> Result<(), String> {
    let info = file.metadata().map_err(super::io_error)?;
    if !info.is_file()
        || info.dev() != number(&source["dev"])?
        || info.ino() != number(&source["inode"])?
        || info.len() != number(&source["bytes"])?
        || Some(info.mtime() * 1_000_000_000 + info.mtime_nsec()) != source["mtime_ns"].as_i64()
    {
        return Err("原始采集文件已变化，无法导出".into());
    }
    Ok(())
}

fn write_requests(source: &Value, file: &File, target: &File) -> Result<u64, String> {
    let pid = pid(source)?;
    let cutoff = number(&source["cutoff"])?;
    let mut names = HashMap::new();
    for (name, device) in devices(source)? {
        if !name.starts_with("/dev/") || name.contains(['\t', '\r', '\n']) {
            return Err("采集设备名无效".into());
        }
        names.insert(device, name);
    }
    let mut records = RecordReader::new(file);
    let mut output = BufWriter::new(target);
    let mut count = 0;
    let write_error = |e: io::Error| format!("无法写入 TXT：{e}");
    writeln!(output, "time_ns\tdevice\tpid\trw\tlba\tbytes").map_err(write_error)?;
    // 与图表共用 D 事件和进程生存边界。按原始顺序输出，不排序、不将大文本传回界面。
    while let Some(record) = records.next_record()? {
        let Some(name) = names.get(&record.device) else {
            continue;
        };
        if record.issued(pid, cutoff) {
            writeln!(
                output,
                "{}\t{name}\t{}\t{}\t{}\t{}",
                record.stamp,
                record.pid,
                if record.read { "R" } else { "W" },
                record.sector,
                record.size
            )
            .map_err(write_error)?;
            count += 1;
        }
    }
    if count == 0 {
        return Err("该会话没有匹配的读写请求".into());
    }
    check_source(file, source)?;
    output
        .flush()
        .and_then(|_| target.sync_all())
        .map_err(write_error)?;
    Ok(count)
}

pub(crate) fn export(source: &Value, path: &Path) -> Result<u64, String> {
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(string(&source["raw"])?)
        .map_err(|error| format!("无法打开原始采集文件：{error}"))?;
    check_source(&file, source)?;
    let exists = "文件已存在，请更换文件名";
    if path.try_exists().map_err(super::io_error)? {
        return Err(exists.into());
    }
    // 同目录暂存，写入完整后以不覆盖方式发布。包括目标在导出过程中被创建的情况。
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let part = path.with_file_name(format!(".redesk-txt-{}-{stamp}.part", std::process::id()));
    let target = OpenOptions::new()
        .write(true)
        .mode(0o600)
        .create_new(true)
        .open(&part)
        .map_err(|error| format!("无法创建 TXT 文件：{error}"))?;
    let result = write_requests(source, &file, &target).and_then(|rows| {
        fs::hard_link(&part, path).map_err(|error| {
            if error.kind() == io::ErrorKind::AlreadyExists {
                exists.to_string()
            } else {
                format!("无法保存 TXT，请改用支持硬链接的本地目录：{error}")
            }
        })?;
        Ok(rows)
    });
    drop(target);
    let _ = fs::remove_file(part);
    result
}
