use super::{worker, Decoder, RecordReader};
use serde_json::{json, Value};
use std::{
    fs,
    io::Cursor,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};

struct Workspace(PathBuf);

impl Workspace {
    fn new() -> Self {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path =
            std::env::temp_dir().join(format!("redesk-trace-{}-{suffix}", std::process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run(mode: &str, input: Vec<u8>) -> Vec<Value> {
    let mut output = Vec::new();
    worker(mode, &mut Cursor::new(input), &mut output).unwrap();
    String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn line(value: &Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(value).unwrap();
    bytes.push(b'\n');
    bytes
}

fn data(replies: &[Value]) -> &Value {
    let reply = replies.last().unwrap();
    assert_eq!(reply["ok"], true, "{reply}");
    &reply["data"]
}

#[test]
fn native_trace_matches_python_fixture() {
    let workspace = Workspace::new();
    let directory = &workspace.0;
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let python = std::env::var_os("REDESK_PYTHON")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let local = root.join(".venv-linux/bin/python");
            if local.is_file() {
                local
            } else {
                PathBuf::from("python3")
            }
        });
    let output = Command::new(python)
        .current_dir(root)
        .args(["-m", "tools.check_long_trace", "--rust-fixture"])
        .arg(directory)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let fixture: Value = serde_json::from_slice(&output.stdout).unwrap();
    let path = directory.join("capture.blktrace");
    let raw = fs::read(&path).unwrap();

    let mut capture = line(&json!({"devices": fixture["devices"], "pid": null}));
    for chunk in raw.chunks(97) {
        capture.extend(line(&json!({"cutoff": 0, "bytes": chunk.len()})));
        capture.extend(chunk);
    }
    capture.extend(line(&json!({"snapshot": true, "finished": true})));
    let mut snapshot = data(&run("capture", capture)).clone();
    assert_eq!(snapshot["offset"], raw.len() as u64);
    assert_eq!(snapshot["pending"], false);
    let per_device = snapshot["features"]
        .as_object_mut()
        .unwrap()
        .remove("device_features")
        .unwrap();
    assert_eq!(per_device["/dev/sdb"]["sizes"][0], 126);
    assert_eq!(snapshot["features"], fixture["preview"]);
    assert_eq!(data(&run("short_depth", raw)), &fixture["short_depth"]);

    let mut rows = Vec::new();
    for row in fixture["short_rows"].as_array().unwrap() {
        rows.extend(line(row));
    }
    let mut short = line(&json!({"device": "/dev/sda", "origin": 30}));
    short.extend(rows.clone());
    assert_eq!(data(&run("short_mqsim", short)), &fixture["short_mqsim"]);
    let counts = data(&run("short_rows", rows)).clone();
    assert_eq!(counts["reads"], fixture["preview"]["reads"]);
    assert_eq!(counts["sizes"], fixture["preview"]["sizes"]);
    assert_eq!(counts["lba"], fixture["preview"]["lba"]);

    let options =
        json!({"directory": directory, "devices": fixture["devices"], "pid": null, "cutoff": 0});
    let exported = data(&run("export", line(&options))).clone();
    assert_eq!(exported["rows"], fixture["count"]);
    let expected = fixture["paths"].as_array().unwrap();
    let paths = exported["paths"].as_array().unwrap();
    assert_eq!(paths.len(), expected.len());
    for (path, pair) in paths.iter().zip(expected) {
        let path = Path::new(path.as_str().unwrap());
        assert_eq!(path, directory.join(pair[0].as_str().unwrap()));
        assert_eq!(
            fs::read(path).unwrap(),
            pair[1].as_str().unwrap().as_bytes()
        );
    }

    let mut source = json!({"raw": path, "device": "/dev/sda", "device_number": 8 << 20,
        "pid": null, "cutoff": 0, "depth": null});
    assert_eq!(data(&run("fio", line(&source))), &fixture["profile"]);
    source["directory"] = json!(directory);
    let job = data(&run("fio", line(&source)))
        .as_str()
        .unwrap()
        .to_owned();
    let reference = fixture["job"].as_str().unwrap();
    let normalize = |contents: &str| {
        contents
            .lines()
            .filter(|line| !line.starts_with("filename_format="))
            .collect::<Vec<_>>()
            .join("\n")
    };
    assert_eq!(normalize(&job), normalize(reference));
    let check = |name, contents: &str| {
        let file = directory.join(name);
        fs::write(&file, contents).unwrap();
        match Command::new("fio").arg("--parse-only").arg(&file).output() {
            Ok(output) => assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => panic!("fio: {error}"),
        }
    };
    check("native.fio", &job);
    check("python.fio", reference);
}

#[test]
fn big_endian_header_and_incomplete_records() {
    let mut raw = [0u8; 50];
    raw[0..4].copy_from_slice(&0x65617407u32.to_be_bytes());
    raw[8..16].copy_from_slice(&123u64.to_be_bytes());
    raw[24..28].copy_from_slice(&4096u32.to_be_bytes());
    raw[28..32].copy_from_slice(&((1 << 16) | 7u32).to_be_bytes());
    raw[46..48].copy_from_slice(&2u16.to_be_bytes());
    let mut decoder = Decoder::default();
    decoder
        .feed(&raw[..49], |_| panic!("record payload is incomplete"))
        .unwrap();
    decoder
        .feed(&raw[49..], |row| {
            assert_eq!((row.stamp, row.offset, row.read), (123, 50, true))
        })
        .unwrap();
    assert!(RecordReader::new(&raw[..49]).next_record().is_err());
}

fn txt_source(directory: &Path, bytes: &[u8]) -> Value {
    use std::os::unix::fs::MetadataExt;
    let path = directory.join("capture.blktrace");
    fs::write(&path, bytes).unwrap();
    let metadata = fs::metadata(&path).unwrap();
    json!({
        "raw": path, "bytes": metadata.len(), "dev": metadata.dev(), "inode": metadata.ino(),
        "mtime_ns": metadata.mtime() * 1_000_000_000 + metadata.mtime_nsec(),
        "devices": {"/dev/sda": 8 << 20, "/dev/sdb": (8 << 20) | 16},
        "pid": 42, "cutoff": 30
    })
}

fn request(time: u64, pid: u32, minor: u32, action: u32) -> [u8; 48] {
    let mut raw = [0; 48];
    raw[0..4].copy_from_slice(&0x65617407u32.to_le_bytes());
    raw[8..16].copy_from_slice(&time.to_le_bytes());
    raw[16..24].copy_from_slice(&9_007_199_254_740_993u64.to_le_bytes());
    raw[24..28].copy_from_slice(&4096u32.to_le_bytes());
    raw[28..32].copy_from_slice(&action.to_le_bytes());
    raw[32..36].copy_from_slice(&pid.to_le_bytes());
    raw[36..40].copy_from_slice(&((8 << 20) | minor).to_le_bytes());
    raw
}

#[test]
fn txt_stream_filters_session_devices_pid_cutoff_and_non_issue_events() {
    let workspace = Workspace::new();
    let path = workspace.0.join("请求.txt");
    let read = (1 << 16) | 7;
    let raw = [
        request(30, 42, 0, read),
        request(10, 42, 16, (2 << 16) | 7),
        request(20, 42, 0, (1 << 16) | 8),
        request(20, 42, 32, read),
        request(11, 39, 0, read),
        request(31, 42, 0, read),
    ]
    .concat();
    let mut source = txt_source(&workspace.0, &raw);
    assert_eq!(super::export_txt(&source, &path).unwrap(), 2);
    let saved = fs::read_to_string(&path).unwrap();
    assert_eq!(
        saved,
        "time_ns\tdevice\tpid\trw\tlba\tbytes\n\
         30\t/dev/sda\t42\tR\t9007199254740993\t4096\n\
         10\t/dev/sdb\t42\tW\t9007199254740993\t4096\n"
    );
    source["pid"] = Value::Null;
    assert!(super::export_txt(&source, &path).is_err());
    assert_eq!(fs::read_to_string(path).unwrap(), saved);
    assert_eq!(
        super::export_txt(&source, &workspace.0.join("all.txt")).unwrap(),
        4
    );
}

#[test]
fn txt_stream_never_publishes_partial_empty_or_changed_data() {
    let workspace = Workspace::new();
    let path = workspace.0.join("io.txt");
    let mut raw = request(31, 42, 0, (1 << 16) | 7).to_vec();
    let source = txt_source(&workspace.0, &raw);
    assert!(super::export_txt(&source, &path).is_err());
    raw.extend([1, 2, 3]);
    let mut truncated = txt_source(&workspace.0, &raw);
    truncated["pid"] = Value::Null;
    assert!(super::export_txt(&truncated, &path).is_err());
    let mut changed = txt_source(&workspace.0, &raw[..48]);
    changed["pid"] = Value::Null;
    changed["mtime_ns"] = json!(0);
    assert!(super::export_txt(&changed, &path).is_err());
    assert_eq!(fs::read_dir(&workspace.0).unwrap().count(), 1);
    assert!(!path.exists());
}
