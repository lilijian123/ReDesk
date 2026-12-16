//! The host owns the revision seen by the webview. A missing event, reload or
//! resumed window can recover from RAM without asking Python to serialize it.
use serde_json::{json, Value};

pub const FULL: &str = "python-state";
pub const DELTA: &str = "python-delta";
pub const ERROR: &str = "python-stream-error";
const UPDATE: &str = "desktop-update";

#[derive(Default)]
pub struct StateStream {
    subscribed: bool,
    revision: u64,
    snapshot: Option<Value>,
}

impl StateStream {
    pub fn sync(&mut self, previous: Option<u64>) -> Option<Value> {
        self.subscribed = true;
        let current = self.snapshot.as_ref()?;
        let mut reply = json!({ "revision": self.revision });
        if previous != Some(self.revision) {
            reply["state"] = current.clone();
        }
        Some(reply)
    }

    pub fn clear(&mut self) {
        self.snapshot = None;
    }

    // One frame per sample, even if e.g. a scan and a pressure update coincide.
    // The full protocol stays available to windows without a sync handshake.
    pub fn receive(
        &mut self,
        event: &str,
        mut payload: Value,
        observe_files: impl FnOnce(&Value),
    ) -> Option<(&'static str, Value)> {
        let files_changed = if event == FULL && payload.is_object() {
            self.snapshot = Some(payload.take());
            true
        } else if event == DELTA {
            let snapshot = self.snapshot.as_mut()?;
            let Some(changed) = apply(snapshot, &payload) else {
                // Never serve a partially applied frame. The sync command
                // will fall back to a direct read until a new full frame.
                self.clear();
                return None;
            };
            changed
        } else {
            self.clear();
            return None;
        };

        let snapshot = self.snapshot.as_ref()?;
        if files_changed {
            observe_files(&snapshot["files"]);
        }
        self.revision += 1;
        if !self.subscribed {
            return Some((FULL, snapshot.clone()));
        }
        let mut update = json!({ "revision": self.revision });
        if event == FULL {
            update["state"] = snapshot.clone();
        } else {
            update["changes"] = payload;
        }
        Some((UPDATE, update))
    }
}

// Only replace existing slots. New keys and reordered lists are sent as
// complete subtrees rather than ambiguous merge operations (null is a value).
fn apply(snapshot: &mut Value, changes: &Value) -> Option<bool> {
    let mut files_changed = false;
    for change in changes.as_array()? {
        let [segments, value] = change.as_array()?.as_slice() else {
            return None;
        };
        let keys = segments.as_array()?;
        if !(1..=5).contains(&keys.len()) {
            return None;
        }
        files_changed |= keys[0] == "files";
        let mut slot = &mut *snapshot;
        for key in keys {
            slot = match key {
                Value::String(key) => slot.get_mut(key)?,
                Value::Number(index) => slot.get_mut(usize::try_from(index.as_u64()?).ok()?)?,
                _ => return None,
            };
        }
        *slot = value.clone();
    }
    Some(files_changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_subscriber_and_cursor_can_recover_the_same_state() {
        let mut stream = StateStream::default();
        let state = json!({"files":{"generation":1},"memory":{"selected":{"name":"进程"}}});
        let full = stream.receive(FULL, state.clone(), |f| assert_eq!(f["generation"], 1));
        assert_eq!(full, Some((FULL, state)));
        let changes = json!([[["files", "generation"], 2]]);
        let copy = stream
            .receive(DELTA, changes, |f| assert_eq!(f["generation"], 2))
            .unwrap();
        assert_eq!(copy.0, FULL);
        assert_eq!(copy.1["files"]["generation"], 2);
        assert_eq!(stream.sync(None).unwrap()["state"], copy.1);
        let changes = json!([[["memory", "selected"], null]]);
        let reply = stream
            .receive(DELTA, changes.clone(), |_| panic!("unrelated scan"))
            .unwrap();
        assert_eq!(reply, (UPDATE, json!({"revision":3,"changes":changes})));
        assert_eq!(stream.sync(Some(3)).unwrap(), json!({"revision":3}));
        let recovered = stream.sync(Some(2)).unwrap();
        assert_eq!(recovered["state"]["files"]["generation"], 2);
        assert!(recovered["state"]["memory"]["selected"].is_null());
    }

    #[test]
    fn invalid_delta_never_leaves_a_partial_cache() {
        let mut stream = StateStream::default();
        assert_eq!(stream.sync(None), None);
        let initial = json!({"long_trace":{"sessions":[{"status":"starting"}]}});
        stream.receive(FULL, initial.clone(), |_| {});
        let change = json!([[["long_trace", "sessions", 0, "status"], "running"]]);
        stream.receive(DELTA, change, |_| {});
        assert_eq!(
            stream.sync(None).unwrap()["state"]["long_trace"]["sessions"][0]["status"],
            "running"
        );
        let bad = json!([
            [["long_trace", "sessions", 0, "status"], "lost"],
            [["absent"], 0]
        ]);
        assert!(stream.receive(DELTA, bad, |_| {}).is_none());
        assert!(stream.sync(Some(2)).is_none());
        let reset = stream.receive(FULL, initial.clone(), |_| {}).unwrap();
        assert_eq!(reset, (UPDATE, json!({"revision":3, "state":initial})));
        stream.receive(ERROR, Value::Null, |_| {});
        assert!(stream.sync(None).is_none());
    }
}
