#[cfg(target_os = "linux")]
mod native;
mod state_stream;

use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::Write,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use tokio::sync::oneshot;

type Pending = HashMap<u64, oneshot::Sender<Value>>;

fn decode_message(line: &[u8]) -> Option<Value> {
    let message: Value = serde_json::from_slice(line).ok()?;
    let event = message["event"].is_string();
    let reply = message["id"].is_u64() && message["reply"]["ok"].is_boolean();
    (event || reply).then_some(message)
}

fn write_message(child: &Mutex<Option<CommandChild>>, message: Value) -> Result<(), String> {
    let line = format!("{message}\n");
    child
        .lock()
        .unwrap()
        .as_mut()
        .ok_or("Python 服务未启动或已退出")?
        .write(line.as_bytes())
        .map_err(|error| error.to_string())
}

#[derive(Default)]
struct Sidecar {
    #[cfg(target_os = "linux")]
    files: native::FileIndexes,
    #[cfg(target_os = "linux")]
    process_host: Arc<native::ProcessHost>,
    stream: Mutex<state_stream::StateStream>,
    child: Arc<Mutex<Option<CommandChild>>>,
    pending: Mutex<Pending>,
    next: AtomicU64,
    closing: AtomicBool,
    uninstalling: AtomicBool,
}

impl Sidecar {
    #[cfg(target_os = "linux")]
    fn write(&self, message: Value) -> Result<(), String> {
        write_message(&self.child, message)
    }

    fn protocol_error(&self) {
        self.stream.lock().unwrap().clear();
        #[cfg(target_os = "linux")]
        self.files.clear();
        // A reply may have been lost *after* a mutation succeeded. Inform
        // pending callers rather than replaying an ambiguous operation.
        let pending = std::mem::take(&mut *self.pending.lock().unwrap());
        for (_, send) in pending {
            let _ = send.send(json!({
                "ok": false, "error": "桌面服务通信异常，操作结果未知，请先核对状态"
            }));
        }
    }

    async fn request(&self, action: &str, payload: Value) -> Result<Value, String> {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (send, receive) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, send);
        let message = json!({"id": id, "action": action, "payload": payload});
        let child = Arc::clone(&self.child);
        // A full stdin pipe must not block the async event loop or shutdown timer.
        let result = tokio::task::spawn_blocking(move || write_message(&child, message))
            .await
            .unwrap_or_else(|error| Err(error.to_string()));
        if let Err(error) = result {
            self.pending.lock().unwrap().remove(&id);
            return Err(error);
        }
        receive.await.map_err(|_| "Python 服务已退出".into())
    }
}

#[tauri::command]
async fn desktop_call(
    state: tauri::State<'_, Arc<Sidecar>>,
    action: String,
    payload: Value,
) -> Result<Value, String> {
    if action.starts_with('_') || !payload.is_object() {
        return Err("无效的桌面服务请求".into());
    }
    if state.closing.load(Ordering::Relaxed) {
        return Err("应用正在关闭".into());
    }
    if action == "state_sync" {
        let cursor = payload["revision"].as_u64();
        if let Some(data) = state.stream.lock().unwrap().sync(cursor) {
            return Ok(json!({"ok": true, "data": data}));
        }
        // The first announcement can race startup; don't block the window.
        let mut reply = state
            .request("state", json!({"refresh_stream": true}))
            .await?;
        if reply["ok"] == true {
            let snapshot = reply["data"].take();
            reply["data"] = json!({"revision": 0, "state": snapshot});
        }
        return Ok(reply);
    }
    #[cfg(target_os = "linux")]
    if let Some(route) = native::route(&action) {
        return route.call(&state, payload).await;
    }
    if action != "deps_uninstall" {
        return state.request(&action, payload).await;
    }
    if state.uninstalling.swap(true, Ordering::Relaxed) {
        return Err("已有卸载操作正在执行".into());
    }
    let reply = state.request(&action, payload).await;
    state.uninstalling.store(false, Ordering::Relaxed);
    reply
}

fn export_contents(reply: &Value) -> Result<&str, String> {
    reply.get("data").and_then(Value::as_str).ok_or_else(|| {
        reply
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("无法生成导出内容")
            .to_string()
    })
}

async fn select_export_path(
    app: &tauri::AppHandle,
    label: &str,
    extension: &str,
    name: &str,
) -> Result<Option<PathBuf>, String> {
    let dialog = app
        .dialog()
        .file()
        .add_filter(label, &[extension])
        .set_file_name(name);
    let selected = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
        .await
        .map_err(|error| error.to_string())?;
    selected
        .map(|selected| selected.into_path().map_err(|error| error.to_string()))
        .transpose()
}

async fn save_export(
    app: &tauri::AppHandle,
    contents: &str,
    label: &str,
    extension: &str,
    name: &str,
) -> Result<Option<PathBuf>, String> {
    let path = select_export_path(app, label, extension, name).await?;
    write_export(path, contents)
}

fn write_export(path: Option<PathBuf>, contents: &str) -> Result<Option<PathBuf>, String> {
    let Some(path) = path else {
        return Ok(None);
    };
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| format!("无法打开导出文件：{error}"))?;
    file.write_all(contents.as_bytes())
        .map_err(|error| format!("无法写入导出文件：{error}"))?;
    Ok(Some(path))
}

#[tauri::command]
async fn export_trace(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<Sidecar>>,
    key: Value,
    device: String,
) -> Result<Option<Value>, String> {
    let reply = state
        .request("_trace_text", json!({"key": key, "device": device}))
        .await?;
    let contents = export_contents(&reply)?;
    let path = save_export(&app, contents, "MQSim trace", "trace", "io.trace").await?;
    Ok(path.map(|path| json!({"path": path, "count": contents.lines().count()})))
}

#[tauri::command]
async fn export_txt(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<Sidecar>>,
    id: String,
) -> Result<Option<Value>, String> {
    #[cfg(target_os = "linux")]
    {
        let Some(path) = select_export_path(&app, "I/O 请求", "txt", "io.txt").await? else {
            return Ok(None);
        };
        let source = state
            .request("_long_trace_txt_source", json!({"id": id}))
            .await?;
        if source["ok"] != true {
            return Err(source["error"]
                .as_str()
                .unwrap_or("无法读取采集会话")
                .into());
        }
        tokio::task::spawn_blocking(move || {
            let count = native::export_txt(&source["data"], &path)?;
            Ok(Some(json!({"path": path, "count": count})))
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (app, state, id);
        Err("长期块 I/O 采集仅支持 Linux".into())
    }
}

#[tauri::command]
async fn export_fio(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<Sidecar>>,
    id: String,
    device: String,
    directory: String,
) -> Result<Option<PathBuf>, String> {
    let payload = json!({"id": id, "device": device, "directory": directory});
    #[cfg(target_os = "linux")]
    let reply = native::Route::FioText.call(&state, payload).await?;
    #[cfg(not(target_os = "linux"))]
    let reply = state.request("long_trace_fio_text", payload).await?;
    let contents = export_contents(&reply)?;
    save_export(&app, contents, "fio 配置", "fio", "workload.fio").await
}

#[tauri::command]
async fn export_fio_comparison(
    app: tauri::AppHandle,
    contents: String,
) -> Result<Option<PathBuf>, String> {
    if contents.len() > 512 * 1024 {
        return Err("对比卡超过 512 KiB".into());
    }
    let card: Value = serde_json::from_str(&contents).map_err(|_| "对比卡并非有效 JSON")?;
    if card["schema"] != "redesk.fio-comparison.v1"
        || !card["a"].is_object()
        || !card["b"].is_object()
    {
        return Err("无法识别 fio 对比卡".into());
    }
    // Destination comes exclusively from the native save dialog, never from an imported report.
    save_export(
        &app,
        &contents,
        "fio 实验对比",
        "json",
        "fio-comparison.json",
    )
    .await
}

fn main() {
    #[cfg(target_os = "linux")]
    if unsafe { libc::geteuid() } == 0 {
        eprintln!("请以普通用户启动 ReDesk");
        std::process::exit(1);
    }
    #[cfg(target_os = "linux")]
    {
        let mut args = std::env::args().skip(1);
        let result = match args.next().as_deref() {
            Some("--native-trace") => {
                Some(native::run_trace_worker(&args.next().unwrap_or_default()))
            }
            Some("--native-scanner") => Some(match (args.next(), args.next(), args.next()) {
                (Some(operation), Some(request), Some(result)) => native::run_scanner(
                    &operation,
                    std::path::Path::new(&request),
                    std::path::Path::new(&result),
                ),
                _ => Err("缺少文件扫描参数".into()),
            }),
            Some("--native-monitor") => Some(native::run_monitor(&args.next().unwrap_or_default())),
            _ => None,
        };
        if let Some(result) = result {
            if let Err(error) = result {
                eprintln!("{error}");
                std::process::exit(1);
            }
            return;
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::new(Sidecar::default()))
        .invoke_handler(tauri::generate_handler![
            desktop_call,
            export_trace,
            export_txt,
            export_fio,
            export_fio_comparison
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let bridge = window.state::<Arc<Sidecar>>();
                if bridge.uninstalling.load(Ordering::Relaxed) {
                    api.prevent_close();
                }
            }
        })
        .setup(|app| {
            let settings = app.path().app_config_dir()?;
            let bridge = app.state::<Arc<Sidecar>>().inner().clone();
            let command = app
                .shell()
                .sidecar("redesk-python")?
                .env("REDESK_STATE_STREAM", "1")
                .arg("--settings-dir")
                .arg(settings.into_os_string())
                .arg("--host-pid")
                .arg(std::process::id().to_string());
            #[cfg(target_os = "linux")]
            let command = {
                let executable = std::env::current_exe()?;
                command
                    .env("REDESK_NATIVE_TRACE", &executable)
                    .env("REDESK_NATIVE_SCANNER", &executable)
                    .env("REDESK_NATIVE_MONITOR", &executable)
                    .env("REDESK_PROCESS_HOST", "1")
            };
            let (mut events, child) = command.spawn()?;
            *bridge.child.lock().unwrap() = Some(child);

            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                while let Some(event) = events.recv().await {
                    match event {
                        CommandEvent::Stdout(line) => {
                            let Some(mut message) = decode_message(&line) else {
                                if !line.iter().all(u8::is_ascii_whitespace) {
                                    bridge.protocol_error();
                                }
                                continue;
                            };
                            #[cfg(target_os = "linux")]
                            if native::handle_process_request(&bridge, &mut message) {
                                continue;
                            }
                            if let Some(
                                event @ (state_stream::FULL
                                | state_stream::DELTA
                                | state_stream::ERROR),
                            ) = message["event"].take().as_str()
                            {
                                let frame = bridge.stream.lock().unwrap().receive(
                                    event,
                                    message["payload"].take(),
                                    |_files| {
                                        #[cfg(target_os = "linux")]
                                        bridge.files.observe(_files);
                                    },
                                );
                                if let Some((name, payload)) = frame {
                                    let _ = app_handle.emit_to("main", name, payload);
                                } else {
                                    #[cfg(target_os = "linux")]
                                    bridge.files.clear();
                                }
                                continue;
                            }
                            let Some(id) = message["id"].as_u64() else {
                                continue;
                            };
                            if let Some(send) = bridge.pending.lock().unwrap().remove(&id) {
                                let _ = send.send(message["reply"].take());
                            }
                        }
                        CommandEvent::Stderr(line) => {
                            eprintln!("{}", String::from_utf8_lossy(&line))
                        }
                        CommandEvent::Error(_) => bridge.protocol_error(),
                        CommandEvent::Terminated(_) => break,
                        _ => {}
                    }
                }
                #[cfg(target_os = "linux")]
                {
                    bridge.process_host.disconnect();
                    bridge.files.clear();
                }
                bridge.child.lock().unwrap().take();
                bridge.stream.lock().unwrap().clear();
                bridge.pending.lock().unwrap().clear();
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("start ReDesk")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested {
                api, code: None, ..
            } = event
            {
                api.prevent_exit();
                let bridge = app.state::<Arc<Sidecar>>().inner().clone();
                if bridge.uninstalling.load(Ordering::Relaxed)
                    || bridge.closing.swap(true, Ordering::Relaxed)
                {
                    return;
                }
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(4),
                        bridge.request("_stop_sidecar", json!({})),
                    )
                    .await;
                    app.exit(0);
                });
            }
        });
}

#[cfg(test)]
mod export_tests {
    use super::{decode_message, write_export, Sidecar};
    use serde_json::json;

    #[test]
    fn reject_incomplete_replies_and_signal_uncertain_results_without_retrying() {
        for input in ["not json", "true", "[]", "{}", r#"{"id":42,"reply":null}"#] {
            assert!(decode_message(input.as_bytes()).is_none());
        }
        assert!(decode_message(br#"{"id":1,"reply":{"ok":true,"data":null}}"#).is_some());
        assert!(decode_message(br#"{"event":"python-stream-error","payload":"busy"}"#).is_some());
        let bridge = Sidecar::default();
        let (sender, mut receiver) = tokio::sync::oneshot::channel();
        bridge.pending.lock().unwrap().insert(42, sender);
        let mut stream = bridge.stream.lock().unwrap();
        stream.receive("python-state", json!({"files":{}}), |_| {});
        drop(stream);
        bridge.protocol_error();
        assert_eq!(receiver.try_recv().unwrap()["ok"], false);
        assert!(bridge.stream.lock().unwrap().sync(None).is_none());
        assert!(bridge.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn cancelling_save_has_no_output_path() {
        assert_eq!(write_export(None, "fio").unwrap(), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn saving_to_a_read_only_filesystem_reports_the_error() {
        let path = std::path::PathBuf::from("/sys/redesk-export-test.fio");
        let error = write_export(Some(path), "fio").unwrap_err();
        assert!(error.starts_with("无法打开导出文件："), "{error}");
    }
}
