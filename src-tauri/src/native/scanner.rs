mod duplicates;
mod matrix;
mod walk;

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
