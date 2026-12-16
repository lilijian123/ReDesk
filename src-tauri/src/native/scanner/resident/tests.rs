use super::*;
use std::{env, path::Path, process::Command};

// Exercise the real Python scanner + classification rules and Tauri's actual
// file route. The test Sidecar has NO child: every warm request must work
// without Python IPC, including external names and duplicate keep hints.
#[test]
fn resident_pages_match_python_and_old_workspaces_expire() {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let local = repo.join(".venv-linux/bin/python");
    let python = env::var_os("REDESK_PYTHON").unwrap_or_else(|| {
        if local.is_file() {
            local.into_os_string()
        } else {
            "python3".into()
        }
    });
    let files = WORKSPACES.map(|_| memory_file().unwrap());
    let output = Command::new(python)
        .current_dir(repo)
        .args(["-m", "tools.check_file_index", "--export"])
        .arg(std::process::id().to_string())
        .args(files.iter().map(|file| file.as_raw_fd().to_string()))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let host = Sidecar::default();
    let lines = std::str::from_utf8(&output.stdout)
        .unwrap()
        .lines()
        .collect::<Vec<_>>();
    assert_eq!(lines.len(), 3);
    for ((workspace, file), line) in WORKSPACES.into_iter().zip(files).zip(lines) {
        let (meta, probes): (Value, Vec<(String, Value, Value)>) =
            serde_json::from_str(line).unwrap();
        let slot = host.files.workspace(workspace).unwrap();
        let loaded = Loaded::read(file, meta).unwrap();
        let stamp = loaded.stamp;
        slot.state.lock().unwrap().loaded = Some(loaded);
        let event = |job| json!({"workspaces": {workspace: {"generation": stamp.0, "duplicates": {"job":job}}}});
        host.files.observe(&event(stamp.1));
        tauri::async_runtime::block_on(async {
            for (action, payload, expected) in &probes {
                let actual = crate::native::route(action)
                    .unwrap()
                    .call(&host, payload.clone())
                    .await
                    .unwrap_or_else(|e| panic!("{action} {payload}: {e}"));
                assert_eq!(&actual, expected, "{action} {payload}");
            }
        });
        host.files.observe(&event(stamp.1 + 1));
        assert!(slot.state.lock().unwrap().loaded.is_none());
    }
}

#[test]
fn concurrent_changes_reject_publication_of_the_previous_generation() {
    let slot = Slot::default();
    let old = slot.state.lock().unwrap().epoch;
    let first = slot.changing();
    let second = slot.changing();
    drop(first);
    assert!(slot.state.lock().unwrap().changing > 0);
    drop(second);
    let state = slot.state.lock().unwrap();
    assert_ne!(state.epoch, old);
    assert_eq!(state.changing, 0);
}

#[test]
fn truncated_handoff_is_not_treated_as_a_successful_empty_scan() {
    let file = memory_file().unwrap();
    let meta = json!({"version":1, "generation":1,"job":1,"roots":["/root"],"groups":1,
                      "count":1,"reasons":[]});
    assert!(Loaded::read(file, meta).is_err());
}

#[test]
fn a_new_duplicate_job_during_import_invalidates_the_outstanding_load() {
    let host = FileIndexes::default();
    let slot = host.workspace("duplicates").unwrap();
    let event =
        |job| json!({"workspaces":{"duplicates":{"generation":3,"duplicates":{"job":job}}}});
    host.observe(&event(2));
    let epoch = slot.state.lock().unwrap().epoch;
    host.observe(&event(2));
    assert_eq!(slot.state.lock().unwrap().epoch, epoch);
    host.observe(&event(3));
    assert_ne!(slot.state.lock().unwrap().epoch, epoch);
}

#[test]
fn aggregate_bytes_for_sparse_files_do_not_wrap_or_saturate() {
    use std::io::{Seek, Write};
    let mut file = memory_file().unwrap();
    writeln!(
        file,
        "{}",
        json!({"id":"large","name":"L","category":"","risk":"medium",
            "reason":"R","recommended":false,"keep_one":false,"count":3})
    )
    .unwrap();
    for name in b"abc" {
        file.write_all(&8_000_000_000_000_000_000u64.to_le_bytes())
            .unwrap();
        file.write_all(&[0; 12]).unwrap();
        file.write_all(&1u32.to_le_bytes()).unwrap();
        file.write_all(&[*name]).unwrap();
    }
    file.rewind().unwrap();
    let loaded = Loaded::read(
        file,
        json!({"version":1, "generation":1,"job":1,
         "roots":["/data"],"groups":1,"count":3,"reasons":[]}),
    )
    .unwrap();
    let groups = loaded
        .index
        .lock()
        .unwrap()
        .query(false, &json!({}))
        .unwrap();
    assert_eq!(groups[0]["bytes"].as_f64(), Some(24e18));
}
