//! The first query after a scan imports a compact, read-only view. Later rows
//! and group queries stay in Tauri. All authority (preview, identity, execute,
//! AI and duplicate comparisons) remains in the original workspace service.
use super::query::{Header, Index};
use crate::Sidecar;
use serde_json::{json, Value};
use std::{
    fs::File,
    os::fd::{AsRawFd, FromRawFd},
    sync::{Arc, Mutex},
};

const WORKSPACES: [&str; 3] = ["cleanup", "large", "duplicates"];

fn memory_file() -> std::io::Result<File> {
    // SAFETY: static NUL-terminated name; on success this owns the new fd.
    let fd = unsafe { libc::memfd_create(c"redesk-file-index".as_ptr(), libc::MFD_CLOEXEC) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

#[derive(Clone)]
struct Loaded {
    stamp: (u64, u64),
    index: Arc<Mutex<Index>>,
}

impl Loaded {
    fn read(file: File, metadata: Value) -> Result<Self, String> {
        let header: Header = serde_json::from_value(metadata).map_err(|e| e.to_string())?;
        Ok(Self {
            stamp: (header.generation, header.job),
            index: Arc::new(Mutex::new(Index::read(file, header)?)),
        })
    }
}

#[derive(Default)]
struct State {
    epoch: u64,
    changing: usize,
    unavailable: bool,
    observed: Option<(u64, u64)>,
    loaded: Option<Loaded>,
}

impl State {
    fn invalidate(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.unavailable = false;
        self.observed = None;
        self.loaded = None;
    }
}

#[derive(Default)]
struct Slot {
    state: Mutex<State>,
    // Coalesce the React group's and page's simultaneous initial queries.
    loading: tokio::sync::Mutex<()>,
}

struct Change<'a>(&'a Slot);

impl Drop for Change<'_> {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().changing -= 1;
    }
}

impl Slot {
    fn changing(&self) -> Change<'_> {
        let mut state = self.state.lock().unwrap();
        state.invalidate();
        state.changing += 1;
        Change(self)
    }

    async fn get(
        &self,
        bridge: &Sidecar,
        workspace: &str,
    ) -> Result<Option<(u64, Loaded)>, String> {
        let _loading = self.loading.lock().await;
        let epoch = {
            let state = self.state.lock().unwrap();
            if state.changing > 0 || state.unavailable {
                return Ok(None);
            }
            if let Some(loaded) = &state.loaded {
                return Ok(Some((state.epoch, loaded.clone())));
            }
            state.epoch
        };

        // No display paths or raw file content are ever written to disk.
        // A restricted /proc, unsupported names, old sidecar, over-budget or
        // incomplete handoff must fall back to Python, never a partial index.
        let loaded = if let Ok(file) = memory_file() {
            let ticket = json!({
                "workspace": workspace, "host": std::process::id(), "fd": file.as_raw_fd()
            });
            let mut reply = bridge.request("_file_query_snapshot", ticket).await?;
            if reply["ok"] == true && reply["data"].is_null() {
                return Ok(None); // Not settled yet. Try again after the scan.
            }
            let metadata = reply["data"].take();
            tokio::task::spawn_blocking(move || Loaded::read(file, metadata))
                .await
                .ok()
                .and_then(Result::ok)
        } else {
            None
        };
        let mut state = self.state.lock().unwrap();
        if state.epoch != epoch {
            return Ok(None);
        }
        state.unavailable = loaded.is_none();
        state.loaded = loaded.clone();
        Ok(loaded.map(|index| (epoch, index)))
    }
}

#[derive(Default)]
pub(crate) struct FileIndexes {
    slots: [Slot; 3],
}

impl FileIndexes {
    fn workspace(&self, workspace: &str) -> Option<&Slot> {
        WORKSPACES
            .iter()
            .position(|&name| name == workspace)
            .map(|id| &self.slots[id])
    }

    pub(crate) fn clear(&self) {
        for slot in &self.slots {
            slot.state.lock().unwrap().invalidate();
        }
    }

    pub(crate) fn observe(&self, files: &Value) {
        for (name, slot) in WORKSPACES.iter().zip(&self.slots) {
            let snapshot = &files["workspaces"][*name];
            let (Some(generation), Some(job)) = (
                snapshot["generation"].as_u64(),
                snapshot["duplicates"]["job"].as_u64(),
            ) else {
                continue;
            };
            let mut state = slot.state.lock().unwrap();
            let stamp = (generation, job);
            let previous = state
                .loaded
                .as_ref()
                .map(|index| index.stamp)
                .or(state.observed);
            // A state update can arrive before the initial import completes.
            // A delayed older frame must not evict a newer imported view.
            if previous.is_some_and(|prior| prior < stamp) {
                state.invalidate();
            }
            state.observed = Some(previous.unwrap_or(stamp).max(stamp));
        }
    }

    pub(crate) async fn call(
        &self,
        bridge: &Sidecar,
        action: &str,
        payload: Value,
    ) -> Result<Value, String> {
        let workspace = match (action, payload.get("workspace")) {
            ("demo", _) | (_, None) => "cleanup",
            (_, Some(value)) => value.as_str().unwrap_or(""),
        };
        let Some(slot) = self.workspace(workspace) else {
            return bridge.request(action, payload).await;
        };
        if !matches!(action, "file_rows" | "file_groups") {
            // Also handles cleanup_execute, which can replace a batch without
            // incrementing the scan generation, and Settings > demo startup.
            let _change = (action != "matrix").then(|| slot.changing());
            return bridge.request(action, payload).await;
        }
        let rows = action == "file_rows";
        if supported(workspace, rows, &payload) {
            if let Some((epoch, loaded)) = slot.get(bridge, workspace).await? {
                let params = payload.clone();
                let query = tokio::task::spawn_blocking(move || {
                    loaded.index.lock().unwrap().query(rows, &params)
                })
                .await
                .map_err(|error| error.to_string())?;
                if slot.state.lock().unwrap().epoch == epoch {
                    return Ok(match query {
                        Ok(data) => {
                            let mut reply = json!({"ok": true});
                            reply["data"] = data;
                            reply
                        }
                        Err(error) => json!({"ok":false, "error":error}),
                    });
                }
            }
        }
        bridge.request(action, payload).await
    }
}

// Preserve legacy Python calls with a tool different from the workspace,
// non-canonical scopes and unknown arguments (including their validation).
fn supported(workspace: &str, rows: bool, payload: &Value) -> bool {
    let tool = match payload.get("tool") {
        None => "cleanup",
        Some(value) if value == "duplicate" => "duplicates",
        Some(value) => value.as_str().unwrap_or(""),
    };
    if tool != workspace {
        return false;
    }
    let Some(fields) = payload.as_object() else {
        return false;
    };
    fields.iter().all(|(key, value)| match key.as_str() {
        "workspace" | "tool" | "minimum" => true,
        "risk" | "category" | "query" => value.as_str().is_some_and(|s| s.len() <= 16384),
        "scope" => value.as_str().is_some_and(|s| {
            s.is_empty()
                || s == "/"
                || (s.starts_with('/')
                    && s.split('/')
                        .skip(1)
                        .all(|part| !matches!(part, "" | "." | "..")))
        }),
        "group" | "offset" | "limit" | "sort" | "descending" => rows,
        _ => false,
    })
}

#[cfg(test)]
mod tests;
