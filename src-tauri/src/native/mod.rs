mod reclaim;
mod scanner;
mod unlinked;
mod sys_monitor;
mod trace;

use crate::Sidecar;
use serde_json::{json, Value};

type Handler = fn(Value) -> Result<Value, String>;

pub(super) use scanner::run as run_scanner;
pub(super) use sys_monitor::run as run_monitor;
pub(super) use trace::run as run_trace_worker;

pub(super) enum Route {
    Unlinked,
    CleanupPreview,
    FioProfile,
    FioText,
    Files(&'static str),
    Monitor(&'static str),
}

pub(super) fn route(action: &str) -> Option<Route> {
    match action {
        "unlinked_files" => Some(Route::Unlinked),
        "cleanup_preview" => Some(Route::CleanupPreview),
        "long_trace_fio_profile" => Some(Route::FioProfile),
        "long_trace_fio_text" => Some(Route::FioText),
        "scan" => Some(Route::Files("scan")),
        "matrix" => Some(Route::Files("matrix")),
        "duplicates" => Some(Route::Files("duplicates")),
        "process_rows" => Some(Route::Monitor("process_rows")),
        "process_select" => Some(Route::Monitor("process_select")),
        "process_stop" => Some(Route::Monitor("process_stop")),
        "process_limit_apply" => Some(Route::Monitor("process_limit_apply")),
        "process_limit_clear" => Some(Route::Monitor("process_limit_clear")),
        "pressure_guard_save" => Some(Route::Monitor("pressure_guard_save")),
        "pressure_guard_restore" => Some(Route::Monitor("pressure_guard_restore")),
        "directory_add" => Some(Route::Monitor("directory_add")),
        "directory_remove" => Some(Route::Monitor("directory_remove")),
        "directory_rows" => Some(Route::Monitor("directory_rows")),
        "directory_growth" => Some(Route::Monitor("directory_growth")),
        "directory_growth_preview" => Some(Route::Monitor("directory_growth_preview")),
        _ => None,
    }
}

impl Route {
    pub(super) async fn call(self, sidecar: &Sidecar, payload: Value) -> Result<Value, String> {
        let valid = match self {
            Self::Unlinked => return invoke(unlinked::report, payload).await,
            Self::CleanupPreview => {
                let mut preview = sidecar.request("_cleanup_preview_native", payload).await?;
                return if preview["ok"] == true {
                    invoke(reclaim::decorate, preview["data"].take()).await
                } else {
                    Ok(preview)
                };
            }
            Self::FioProfile => payload.get("directory").is_none(),
            Self::FioText => payload["directory"].is_string(),
            // Python owns the workspace and starts the native scanner with its current snapshot.
            Self::Files(action) => return sidecar.request(action, payload).await,
            // The sidecar still owns selection, settings, and the public state snapshot.
            Self::Monitor(action) => return sidecar.request(action, payload).await,
        };
        if !valid {
            return Ok(json!({"ok": false, "error": "无效的 fio 导出参数"}));
        }
        let mut source = sidecar.request("_long_trace_fio_source", payload).await?;
        if source["ok"] != true {
            return Ok(source);
        }
        invoke(trace::fio_from_source, source["data"].take()).await
    }
}

pub(super) async fn invoke(handler: Handler, payload: Value) -> Result<Value, String> {
    let reply = tokio::task::spawn_blocking(move || handler(payload))
        .await
        .map_err(|error| error.to_string())?;

    Ok(match reply {
        Ok(data) => json!({"ok": true, "data": data}),
        Err(error) => json!({"ok": false, "error": error}),
    })
}

#[cfg(test)]
mod tests {
    use super::{invoke, route};
    use serde_json::json;

    #[test]
    fn unmigrated_actions_have_no_native_handler() {
        for action in ["deps_uninstall", "python_env_rows", "ai", "unknown"] {
            assert!(route(action).is_none(), "{action} must use the sidecar");
        }
    }

    #[test]
    fn native_handlers_use_the_sidecar_reply_format() {
        let payload = json!({"roots": ["/tmp/测试"], "offset": 2});
        let success = tauri::async_runtime::block_on(invoke(Ok, payload.clone())).unwrap();
        assert_eq!(success, json!({"ok": true, "data": payload}));

        let failure =
            tauri::async_runtime::block_on(invoke(|_| Err("无效的路径".into()), json!({})))
                .unwrap();
        assert_eq!(failure, json!({"ok": false, "error": "无效的路径"}));
    }
}
