//! The host owns the desktop sampler. The sidecar requests only the small
//! state it needs over the existing stdio pipes; page reads stay in Rust.
use super::process::{self, ProcessMonitor};
use crate::Sidecar;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const OFFLINE: &str = "进程监测服务已断开";

#[derive(Default)]
struct Session {
    ready: bool,
    monitor: Arc<Mutex<ProcessMonitor>>,
}

pub(crate) struct ProcessHost {
    session: Mutex<Option<Session>>,
}

impl Default for ProcessHost {
    fn default() -> Self {
        Self {
            session: Mutex::new(Some(Session::default())),
        }
    }
}

impl ProcessHost {
    pub fn connected(&self) -> bool {
        self.session
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|s| s.ready)
    }

    // Terminal: never let a late response set the ready flag again. Dropping
    // the session also releases the sampler after in-flight readers finish.
    pub fn disconnect(&self) {
        self.session.lock().unwrap().take();
    }

    fn monitor(&self) -> Result<Arc<Mutex<ProcessMonitor>>, String> {
        self.session
            .lock()
            .unwrap()
            .as_ref()
            .map(|s| s.monitor.clone())
            .ok_or_else(|| OFFLINE.into())
    }

    pub fn query(&self, request: Value) -> Result<Value, String> {
        // Release the monitor lock before indexing, filtering or serializing.
        let snapshot = self.monitor()?.lock().unwrap().snapshot()?;
        let rows = snapshot.query(&request)?;
        if !self.connected() {
            return Err(OFFLINE.into());
        }
        Ok(rows)
    }

    fn read(&self, action: &str, payload: Value) -> Result<Value, String> {
        match action {
            "sample" if payload["compact"] == true => {}
            "rows" | "lookup" | "active" | "replay" | "replay_growth" => {}
            _ => return Err("无效的进程快照请求".into()),
        }
        // Hold the session lock only for the handoff, not during procfs I/O.
        let monitor = self.monitor()?;
        let result = process::handle(action, payload, &mut monitor.lock().unwrap())?;
        let mut session = self.session.lock().unwrap();
        session.as_mut().ok_or(OFFLINE)?.ready |= action == "sample";
        Ok(result)
    }
}

pub(crate) fn handle_process_request(bridge: &Arc<Sidecar>, message: &mut Value) -> bool {
    if message["event"] != "process-read" {
        return false;
    }
    let Some(seq) = message["seq"].as_u64() else {
        return true;
    };
    let action = message["action"].take();
    let payload = message["payload"].take();
    let bridge = Arc::clone(bridge);
    // Never run procfs reads or block on stdin backpressure on the stdout
    // reader task. Neither the monitor nor the pending map is held on write.
    tokio::task::spawn_blocking(move || {
        let mut response = json!({"process_reply":seq, "ok":true});
        match bridge
            .process_host
            .read(action.as_str().unwrap_or(""), payload)
        {
            Ok(data) => response["data"] = data,
            Err(error) => {
                response["ok"] = Value::Bool(false);
                response["error"] = Value::String(error);
            }
        }
        let _ = bridge.write(response);
    });
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    #[test]
    fn a_late_sample_does_not_reconnect_a_disconnected_sidecar() {
        let host = ProcessHost::default();
        let sample = json!({"epoch": 1.0, "compact": true});
        host.read("sample", sample.clone()).unwrap();
        assert!(host.connected());
        host.disconnect();
        assert!(host.read("sample", sample).is_err());
        assert!(!host.connected());
        assert!(host.query(json!({})).is_err());
    }

    #[test]
    fn disconnect_does_not_wait_for_procfs_or_resurrect_an_inflight_sample() {
        use std::time::{Duration, Instant};
        let host = Arc::new(ProcessHost::default());
        let monitor = host.monitor().unwrap();
        let weak = Arc::downgrade(&monitor);
        let blocked = monitor.lock().unwrap();
        let other = host.clone();
        let reader =
            std::thread::spawn(move || other.read("sample", json!({"epoch":1.0,"compact":true})));
        let deadline = Instant::now() + Duration::from_secs(5);
        while Arc::strong_count(&monitor) < 3 {
            assert!(
                Instant::now() < deadline,
                "sample did not acquire its session"
            );
            std::thread::yield_now();
        }
        host.disconnect();
        drop(blocked);
        drop(monitor);
        assert_eq!(reader.join().unwrap().unwrap_err(), OFFLINE);
        assert!(!host.connected());
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn tauri_process_route_operates_with_no_python_child_after_handshake() {
        let bridge = Sidecar::default();
        assert!(!bridge.process_host.connected());
        assert!(bridge.process_host.read("stop", json!({})).is_err());
        bridge
            .process_host
            .read("sample", json!({"epoch":1.0, "compact":true}))
            .unwrap();
        let call = |payload| {
            tauri::async_runtime::block_on(
                crate::native::route("process_rows")
                    .unwrap()
                    .call(&bridge, payload),
            )
            .unwrap()
        };
        let pid = std::process::id();
        let page = call(json!({"query":pid.to_string(), "tree": true}));
        assert_eq!(page["ok"], true);
        assert!(page["data"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["key"][0] == pid));
        assert_eq!(call(json!({"limit":0}))["ok"], false);
        assert!(bridge.child.lock().unwrap().is_none());
        assert_eq!(bridge.next.load(Ordering::Relaxed), 0);
    }
}
