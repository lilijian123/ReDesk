mod classify;
mod duplicates;
pub(super) mod matrix;
mod query;
mod resident;
mod walk;

pub(crate) use resident::FileIndexes;

use serde_json::{json, Value};
use std::{
    fs::{File, OpenOptions},
    io::{self, BufReader, BufWriter, Write},
    path::Path,
};

pub(crate) fn run(operation: &str, request: &Path, result: &Path) -> Result<(), String> {
    let mut stdout = io::stdout().lock();
    let write_line = |stdout: &mut io::StdoutLock<'_>, value: Value| {
        serde_json::to_writer(&mut *stdout, &value).map_err(|error| error.to_string())?;
        stdout
            .write_all(b"\n")
            .and_then(|_| stdout.flush())
            .map_err(|error| error.to_string())
    };
    let status = (|| -> Result<(), String> {
        let input = BufReader::new(File::open(request).map_err(|error| error.to_string())?);
        let options = serde_json::from_reader(input).map_err(|error| error.to_string())?;
        let progress = |value| write_line(&mut stdout, json!({"progress": value}));
        let data = match operation {
            "classify" => classify::classify(options),
            "scan" => walk::scan(options, progress),
            "duplicates" => duplicates::duplicates(options, progress),
            "matrix" => matrix::matrix(options),
            _ => Err("不支持的文件扫描操作".into()),
        }?;
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(result)
            .map_err(|error| error.to_string())?;
        let mut output = BufWriter::new(file);
        serde_json::to_writer(&mut output, &data).map_err(|error| error.to_string())?;
        output.flush().map_err(|error| error.to_string())
    })();
    let reply = match status {
        Ok(()) => json!({"ok": true}),
        Err(error) => json!({"ok": false, "error": error}),
    };
    write_line(&mut stdout, reply)
}

#[test]
fn ordinary_gguf_is_read_only_in_cleanup() {
    use std::{env, fs, process::Command};

    let root = env::temp_dir().join(format!("redesk-gguf-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    fs::write(root.join("local.gguf"), b"GGUF").unwrap();
    let snapshot = walk::scan(
        json!({"root": root, "minimum": 0, "exclusions": [], "virtual_paths": []}),
        |_| Ok(()),
    )
    .unwrap();
    // Exercise the same metadata contract and shared classifier as the desktop scanner.
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let local = repo.join(".venv-linux/bin/python");
    let python = env::var_os("REDESK_PYTHON").unwrap_or_else(|| {
        if local.is_file() {
            local.into_os_string()
        } else {
            "python3".into()
        }
    });
    let status = Command::new(python)
        .current_dir(repo)
        .arg("-c")
        .arg(
            r#"
import json, sys
from pathlib import Path
from types import SimpleNamespace
from src.core.cleanup import classify_cleanup
from src.core.files import FileRecord
root = Path(sys.argv[1])
files = {row[0]: FileRecord(root, *row) for row in json.loads(sys.argv[2])}
result = classify_cleanup(SimpleNamespace(root=root, files=files))
assert result.by_file['local.gguf'].category == 'ai'
assert result.readonly_records() == [files['local.gguf']]
assert not result.recommended_records()
"#,
        )
        .arg(&root)
        .arg(snapshot["files"].to_string())
        .status()
        .unwrap();
    fs::remove_dir_all(root).unwrap();
    assert!(status.success());
}

#[test]
fn desktop_file_queries_and_snapshot_changes_go_through_the_resident_index() {
    for action in [
        "file_rows",
        "file_groups",
        "scan",
        "scan_cancel",
        "duplicates",
        "duplicates_cancel",
        "cleanup_execute",
        "demo",
    ] {
        assert!(
            matches!(super::route(action), Some(super::Route::Files(_))),
            "{action}"
        );
    }
}
