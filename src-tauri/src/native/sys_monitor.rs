mod control;
mod directory;
mod history;
mod io_sample;
mod pressure;
mod process;
mod process_host;
mod process_query;
mod process_tree;
mod replay;

pub(crate) use process_host::{handle_process_request, ProcessHost};

use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

fn serve(mut handle: impl FnMut(&str, Value) -> Result<Value, String>) -> Result<(), String> {
    let mut output = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let line = line.map_err(|error| error.to_string())?;
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(mut request) => {
                let payload = request["payload"].take();
                match request["action"].as_str() {
                    Some(action) => match handle(action, payload) {
                        Ok(data) => json!({"ok": true, "data": data}),
                        Err(error) => json!({"ok": false, "error": error}),
                    },
                    None => json!({"ok": false, "error": "无效的系统监测请求"}),
                }
            }
            Err(error) => json!({"ok": false, "error": error.to_string()}),
        };
        serde_json::to_writer(&mut output, &reply).map_err(|error| error.to_string())?;
        output
            .write_all(b"\n")
            .and_then(|_| output.flush())
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub(crate) fn run(domain: &str) -> Result<(), String> {
    match domain {
        "process" => {
            let mut state = process::ProcessMonitor::default();
            serve(|action, payload| process::handle(action, payload, &mut state))
        }
        "control" => {
            let mut state = control::ControlMonitor::default();
            serve(|action, payload| control::handle(action, payload, &mut state))
        }
        "matrix" => {
            let mut tree = None;
            serve(|action, mut payload| {
                if action == "load" {
                    tree = Some(super::scanner::matrix::Tree::build(
                        payload["snapshot"].take(),
                    )?);
                } else if action != "page" {
                    return Err("未知的矩阵请求".into());
                }
                tree.as_mut()
                    .ok_or("矩阵索引已失效")?
                    .page(payload["relative"].as_str().ok_or("无效的矩阵目录")?)
            })
        }
        "directory" => {
            let mut state = directory::DirectoryMonitor::default();
            serve(|action, payload| {
                if action == "io" {
                    io_sample::read(payload)
                } else {
                    directory::handle(action, payload, &mut state)
                }
            })
        }
        _ => Err("不支持的系统监测服务".into()),
    }
}
