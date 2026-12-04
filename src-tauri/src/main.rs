#[cfg(target_os = "linux")]
mod native;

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
const STATE_EVENT: &str = "python-state";

#[derive(Default)]
struct Sidecar {
    child: Mutex<Option<CommandChild>>,
    pending: Mutex<Pending>,
    next: AtomicU64,
    closing: AtomicBool,
    uninstalling: AtomicBool,
}

impl Sidecar {
    fn write(&self, message: Value) -> Result<(), String> {
        let mut child = self.child.lock().unwrap();
        child
            .as_mut()
            .ok_or("Python 服务未启动或已退出")?
            .write(format!("{message}\n").as_bytes())
            .map_err(|error| error.to_string())
    }

    async fn request(&self, action: &str, payload: Value) -> Result<Value, String> {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (send, receive) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, send);
        if let Err(error) = self.write(json!({"id": id, "action": action, "payload": payload})) {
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

fn emit_python_state(app: &tauri::AppHandle, state: Value) -> tauri::Result<()> {
    app.emit_to("main", STATE_EVENT, state)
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

async fn save_export(
    app: &tauri::AppHandle,
    contents: &str,
    label: &str,
    extension: &str,
    name: &str,
) -> Result<Option<PathBuf>, String> {
    let dialog = app.dialog().file().add_filter(label, &[extension]).set_file_name(name);
    let selected = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
        .await
        .map_err(|error| error.to_string())?;
    let path = selected
        .map(|selected| selected.into_path().map_err(|error| error.to_string()))
        .transpose()?;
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
    let reply = state
        .request("long_trace_fio_text", payload)
        .await?;
    let contents = export_contents(&reply)?;
    save_export(&app, contents, "fio 配置", "fio", "workload.fio").await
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
            Some("--native-trace") => Some(native::run_trace_worker(&args.next().unwrap_or_default())),
            Some("--native-scanner") => Some(match (args.next(), args.next(), args.next()) {
                (Some(operation), Some(request), Some(result)) => native::run_scanner(
                    &operation, std::path::Path::new(&request), std::path::Path::new(&result),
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
        .invoke_handler(tauri::generate_handler![desktop_call, export_trace, export_fio])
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
                .arg("--settings-dir")
                .arg(settings.into_os_string())
                .arg("--host-pid")
                .arg(std::process::id().to_string());
            #[cfg(target_os = "linux")]
            let command = {
                let executable = std::env::current_exe()?;
                command.env("REDESK_NATIVE_TRACE", &executable)
                    .env("REDESK_NATIVE_SCANNER", &executable)
                    .env("REDESK_NATIVE_MONITOR", &executable)
            };
            let (mut events, child) = command.spawn()?;
            *bridge.child.lock().unwrap() = Some(child);

            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                while let Some(event) = events.recv().await {
                    match event {
                        CommandEvent::Stdout(line) => {
                            let Ok(mut message) = serde_json::from_slice::<Value>(&line) else {
                                continue;
                            };
                            if message["event"] == STATE_EVENT {
                                let _ = emit_python_state(&app_handle, message["payload"].take());
                                continue;
                            }
                            let Some(id) = message["id"].as_u64() else {
                                continue;
                            };
                            if let Some(send) = bridge.pending.lock().unwrap().remove(&id) {
                                let _ = send.send(message["reply"].take());
                            }
                        }
                        CommandEvent::Stderr(line) => eprintln!("{}", String::from_utf8_lossy(&line)),
                        CommandEvent::Terminated(_) => break,
                        _ => {}
                    }
                }
                bridge.child.lock().unwrap().take();
                bridge.pending.lock().unwrap().clear();
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("start ReDesk")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, code: None, .. } = event {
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
    use super::write_export;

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
