mod scanner;
mod sys_monitor;
mod trace;

use serde_json::{json, Value};

type Handler = fn(Value) -> Result<Value, String>;

pub(super) fn route(_action: &str) -> Option<Handler> {
    // Register each action here when its Rust implementation is ready.
    None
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
