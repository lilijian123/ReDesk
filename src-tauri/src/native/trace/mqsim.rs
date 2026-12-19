use super::RecordReader;
use serde_json::{json, Value};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const RUN_ROWS: usize = 65_536;
const MERGE_FAN_IN: usize = 32;
const PROGRESS_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
struct Request {
    stamp: u64,
    offset: u64,
    sector: u64,
    device: u32,
    sectors: u32,
    read: u8,
}

impl Request {
    fn read_from(input: &mut impl Read) -> io::Result<Option<Self>> {
        let mut bytes = [0; 33];
        match input.read_exact(&mut bytes[..1]) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
            Err(error) => return Err(error),
        }
        input.read_exact(&mut bytes[1..])?;
        Ok(Some(Self {
            stamp: u64::from_le_bytes(bytes[0..8].try_into().unwrap()),
            offset: u64::from_le_bytes(bytes[8..16].try_into().unwrap()),
            sector: u64::from_le_bytes(bytes[16..24].try_into().unwrap()),
            device: u32::from_le_bytes(bytes[24..28].try_into().unwrap()),
            sectors: u32::from_le_bytes(bytes[28..32].try_into().unwrap()),
            read: bytes[32],
        }))
    }

    fn write_to(self, output: &mut impl Write) -> io::Result<()> {
        let mut bytes = [0; 33];
        bytes[0..8].copy_from_slice(&self.stamp.to_le_bytes());
        bytes[8..16].copy_from_slice(&self.offset.to_le_bytes());
        bytes[16..24].copy_from_slice(&self.sector.to_le_bytes());
        bytes[24..28].copy_from_slice(&self.device.to_le_bytes());
        bytes[28..32].copy_from_slice(&self.sectors.to_le_bytes());
        bytes[32] = self.read;
        output.write_all(&bytes)
    }
}

struct Scratch(PathBuf);

impl Scratch {
    fn run(&self, pass: usize, index: usize) -> PathBuf {
        self.0.join(format!("run-{pass}-{index}"))
    }

    fn output(&self, index: usize) -> PathBuf {
        self.0.join(format!("device-{index}"))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn spill(batch: &mut Vec<Request>, path: &Path) -> io::Result<()> {
    batch.sort_unstable();
    let mut output = BufWriter::new(File::create(path)?);
    for row in batch.drain(..) {
        row.write_to(&mut output)?;
    }
    output.flush()
}

fn merge(
    paths: impl IntoIterator<Item = PathBuf>,
    mut emit: impl FnMut(Request) -> io::Result<()>,
) -> io::Result<()> {
    let mut inputs = Vec::new();
    let mut queue = BinaryHeap::new();
    for path in paths {
        let mut input = BufReader::new(File::open(path)?);
        if let Some(row) = Request::read_from(&mut input)? {
            queue.push(Reverse((row, inputs.len())));
        }
        inputs.push(input);
    }
    while let Some(Reverse((row, index))) = queue.pop() {
        emit(row)?;
        if let Some(next) = Request::read_from(&mut inputs[index])? {
            queue.push(Reverse((next, index)));
        }
    }
    Ok(())
}

pub(super) fn export(
    directory: &Path,
    raw: Option<&Path>,
    devices: Vec<(String, u32)>,
    pid: Option<u32>,
    cutoff: u64,
    mut progress: impl FnMut(u64, u64) -> Result<(), String>,
) -> Result<Value, String> {
    let result = (|| -> io::Result<Value> {
        let source = File::open(raw.unwrap_or(&directory.join("capture.blktrace")))?;
        let mut reader =
            RecordReader::new(BufReader::with_capacity(PROGRESS_BYTES as usize, source));
        let mut targets = Vec::new();
        let mut pending = HashMap::<u32, Vec<usize>>::new();
        for (node, device) in devices {
            let mut name = Path::new(&node)
                .file_name()
                .ok_or_else(|| io::Error::other("无法识别导出设备名称"))?
                .to_os_string();
            name.push(".trace");
            let target = directory.join(name);
            if !target.exists() {
                pending.entry(device).or_default().push(targets.len());
            }
            targets.push(target);
        }

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?;
        let scratch = directory.join(format!(
            ".mqsim-export-{}-{}",
            std::process::id(),
            stamp.as_nanos()
        ));
        fs::create_dir(&scratch)?;
        let work = Scratch(scratch);

        let mut origin = u64::MAX;
        let mut rows = 0;
        let mut run_count = 0;
        let mut batch = Vec::with_capacity(RUN_ROWS);
        let mut reported = 0;
        while let Some(record) = reader.next_record().map_err(io::Error::other)? {
            if record.issued(pid, cutoff) {
                rows += 1;
                origin = origin.min(record.stamp);
                if pending.contains_key(&record.device) {
                    batch.push(Request {
                        stamp: record.stamp,
                        offset: record.offset,
                        sector: record.sector,
                        device: record.device,
                        sectors: record.size / 512,
                        read: u8::from(record.read),
                    });
                    if batch.len() == RUN_ROWS {
                        spill(&mut batch, &work.run(0, run_count))?;
                        run_count += 1;
                    }
                }
            }
            if reader.offset - reported >= PROGRESS_BYTES {
                progress(reader.offset, rows).map_err(io::Error::other)?;
                reported = reader.offset;
            }
        }
        progress(reader.offset, rows).map_err(io::Error::other)?;
        if !batch.is_empty() {
            spill(&mut batch, &work.run(0, run_count))?;
            run_count += 1;
        }
        drop(batch);

        // Sequential run names keep the in-memory run list bounded even for large captures.
        let mut pass = 0;
        while run_count > MERGE_FAN_IN {
            for (index, start) in (0..run_count).step_by(MERGE_FAN_IN).enumerate() {
                let group = start..(start + MERGE_FAN_IN).min(run_count);
                let mut output = BufWriter::new(File::create(work.run(pass + 1, index))?);
                merge(group.clone().map(|run| work.run(pass, run)), |row| {
                    row.write_to(&mut output)
                })?;
                output.flush()?;
                for run in group {
                    fs::remove_file(work.run(pass, run))?;
                }
            }
            pass += 1;
            run_count = run_count.div_ceil(MERGE_FAN_IN);
        }

        let mut outputs = Vec::with_capacity(targets.len());
        outputs.resize_with(targets.len(), || None);
        merge((0..run_count).map(|run| work.run(pass, run)), |row| {
            for &index in &pending[&row.device] {
                let slot = &mut outputs[index];
                if slot.is_none() {
                    *slot = Some(BufWriter::new(File::create(work.output(index))?));
                }
                writeln!(
                    slot.as_mut().unwrap(),
                    "{} 0 {} {} {}",
                    row.stamp - origin,
                    row.sector,
                    row.sectors,
                    row.read
                )?;
            }
            Ok(())
        })?;

        let mut paths = Vec::new();
        for (index, (target, output)) in targets.into_iter().zip(outputs).enumerate() {
            if let Some(mut output) = output {
                output.flush()?;
                output.get_ref().sync_all()?;
                drop(output);
                if !target.exists() {
                    fs::rename(work.output(index), &target)?;
                }
            }
            if target.exists() {
                paths.push(target);
            }
        }
        if paths.is_empty() {
            return Err(io::Error::other("所选设备没有可导出的读写请求"));
        }
        Ok(json!({ "rows": rows, "paths": paths }))
    })();
    result.map_err(|error| error.to_string())
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_orders_equal_timestamps_by_record_offset() -> io::Result<()> {
        let path = std::env::temp_dir().join(format!("redesk-mqsim-merge-{}", std::process::id()));
        fs::create_dir(&path)?;
        let work = Scratch(path);
        let first = work.run(0, 0);
        let second = work.run(0, 1);
        let row = |stamp, offset| Request {
            stamp,
            offset,
            sector: 32,
            device: 1,
            sectors: 8,
            read: 1,
        };
        spill(&mut vec![row(12, 8), row(8, 32)], &first)?;
        spill(&mut vec![row(12, 4), row(20, 16)], &second)?;
        let mut keys = Vec::new();
        merge([first, second], |row| {
            keys.push((row.stamp, row.offset));
            Ok(())
        })?;
        assert_eq!(keys, [(8, 32), (12, 4), (12, 8), (20, 16)]);
        Ok(())
    }
}
