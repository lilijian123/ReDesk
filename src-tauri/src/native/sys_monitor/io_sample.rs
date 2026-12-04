use serde_json::{json, Value};
use std::path::Path;

pub(super) fn read(options: Value) -> Result<Value, String> {
    let epoch = options["epoch"].as_f64().ok_or("无效的进程启动时间原点")?;
    let frequency = options["frequency"]
        .as_u64()
        .filter(|value| *value > 0)
        .ok_or("无效的进程时钟频率")? as f64;
    let processes = procfs::process::all_processes().map_err(|error| error.to_string())?;
    let rows: Vec<_> = processes
        .flatten()
        .filter_map(|process| {
            let stat = process.stat().ok()?;
            let written = process.io().ok()?.write_bytes;
            let name = if stat.comm.len() >= 15 {
                process
                    .cmdline()
                    .ok()
                    .and_then(|args| {
                        args.first()
                            .and_then(|cmd| Path::new(cmd).file_name())
                            .and_then(|name| name.to_str())
                            .filter(|name| name.starts_with(&stat.comm))
                            .map(str::to_owned)
                    })
                    .unwrap_or(stat.comm)
            } else {
                stat.comm
            };
            Some((
                stat.pid,
                epoch + stat.starttime as f64 / frequency,
                written,
                name,
            ))
        })
        .collect();
    Ok(json!(rows))
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_io_and_creation_time_of_the_current_process() {
        let frequency = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
        let values = super::read(serde_json::json!({"epoch": 0, "frequency": frequency})).unwrap();
        let current = values
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row[0] == std::process::id())
            .unwrap();
        assert!(current[1].as_f64().unwrap() > 0.0);
        assert!(current[2].as_u64().is_some());
    }
}
