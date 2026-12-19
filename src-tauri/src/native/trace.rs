mod depth;
mod features;
mod fio;
mod mqsim;
#[cfg(test)]
mod tests;
mod txt;

use depth::QueueDepth;
use features::Features;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
};

const MAGIC: u32 = 0x65617407;
const HEADER: usize = 48;
const CHUNK: usize = 256 * 1024;
const REORDER_NS: u64 = 250_000_000;
const MAX_PENDING: usize = 32_768;

#[derive(Clone, Copy)]
struct Record {
    offset: u64,
    stamp: u64,
    sector: u64,
    size: u32,
    pid: u32,
    device: u32,
    code: u8,
    read: bool,
}

impl Record {
    fn issued(&self, pid: Option<u32>, cutoff: u64) -> bool {
        self.code == 7 && pid.is_none_or(|pid| self.pid == pid && self.stamp <= cutoff)
    }

    fn add_depth(self, depth: &mut QueueDepth) {
        if matches!(self.code, 1 | 6 | 7 | 8 | 12) {
            depth.add(
                self.stamp,
                self.device,
                self.code,
                self.sector,
                self.size / 512,
                self.read,
            );
        }
    }
}

#[derive(Default)]
struct Decoder {
    offset: u64,
    little: Option<bool>,
    pending: Vec<u8>,
}

impl Decoder {
    fn feed(&mut self, bytes: &[u8], mut visit: impl FnMut(Record)) -> Result<(), String> {
        self.pending.extend_from_slice(bytes);
        let mut cursor = 0;
        while self.pending.len() - cursor >= 4 {
            let data = &self.pending[cursor..];
            let magic: [u8; 4] = data[..4].try_into().unwrap();
            let little = match self.little {
                Some(little) => little,
                None if u32::from_le_bytes(magic) == MAGIC => true,
                None if u32::from_be_bytes(magic) == MAGIC => false,
                None => return Err("无法识别 blktrace 原始记录版本".into()),
            };
            self.little = Some(little);
            let u32_at = |offset| {
                let bytes = data[offset..offset + 4].try_into().unwrap();
                if little {
                    u32::from_le_bytes(bytes)
                } else {
                    u32::from_be_bytes(bytes)
                }
            };
            if data.len() < HEADER {
                break;
            }
            if u32_at(0) != MAGIC {
                return Err("blktrace 原始记录边界损坏".into());
            }
            let payload = [data[46], data[47]];
            let length = HEADER
                + usize::from(if little {
                    u16::from_le_bytes(payload)
                } else {
                    u16::from_be_bytes(payload)
                });
            if data.len() < length {
                break;
            }
            let u64_at = |offset| {
                let bytes = data[offset..offset + 8].try_into().unwrap();
                if little {
                    u64::from_le_bytes(bytes)
                } else {
                    u64::from_be_bytes(bytes)
                }
            };
            cursor += length;
            self.offset += length as u64;
            let size = u32_at(24);
            let action = u32_at(28);
            let direction = (action >> 16) & 3;
            if action & (1 << 29) == 0 && matches!(direction, 1 | 2) && size != 0 && size % 512 == 0
            {
                visit(Record {
                    offset: self.offset,
                    stamp: u64_at(8),
                    sector: u64_at(16),
                    size,
                    pid: u32_at(32),
                    device: u32_at(36),
                    code: action as u8,
                    read: direction == 1,
                });
            }
        }
        self.pending.drain(..cursor);
        Ok(())
    }
}

struct RecordReader<R> {
    reader: R,
    decoder: Decoder,
    records: std::vec::IntoIter<Record>,
    buffer: Vec<u8>,
    offset: u64,
}

impl<R: Read> RecordReader<R> {
    fn new(reader: R) -> Self {
        Self {
            reader,
            decoder: Decoder::default(),
            records: Vec::new().into_iter(),
            buffer: vec![0; CHUNK],
            offset: 0,
        }
    }

    fn next_record(&mut self) -> Result<Option<Record>, String> {
        loop {
            if let Some(record) = self.records.next() {
                self.offset = record.offset;
                return Ok(Some(record));
            }
            let count = self.reader.read(&mut self.buffer).map_err(io_error)?;
            if count == 0 {
                self.offset = self.decoder.offset;
                return if self.decoder.pending.is_empty() {
                    Ok(None)
                } else {
                    Err("blktrace 文件末尾存在不完整记录".into())
                };
            }
            let mut batch = Vec::new();
            self.decoder
                .feed(&self.buffer[..count], |record| batch.push(record))?;
            self.records = batch.into_iter();
        }
    }
}

fn io_error(error: io::Error) -> String {
    error.to_string()
}

fn number(value: &Value) -> Result<u64, String> {
    value.as_u64().ok_or_else(|| "无效的块轨迹数值".into())
}

fn number32(value: &Value) -> Result<u32, String> {
    u32::try_from(number(value)?).map_err(|_| "无效的块轨迹数值".into())
}

fn string(value: &Value) -> Result<&str, String> {
    value.as_str().ok_or_else(|| "无效的块轨迹文本".into())
}

fn pid(options: &Value) -> Result<Option<u32>, String> {
    if options["pid"].is_null() {
        Ok(None)
    } else {
        number32(&options["pid"]).map(Some)
    }
}

fn devices(options: &Value) -> Result<Vec<(String, u32)>, String> {
    if let Some(entries) = options["devices"].as_array() {
        return entries
            .iter()
            .map(|pair| Ok((string(&pair[0])?.into(), number32(&pair[1])?)))
            .collect();
    }
    options["devices"]
        .as_object()
        .ok_or("未指定块设备")?
        .iter()
        .map(|(name, number)| Ok((name.clone(), number32(number)?)))
        .collect()
}

fn device_name(device: u32) -> String {
    format!("{}:{}", device >> 20, device & ((1 << 20) - 1))
}

fn read_json(input: &mut impl BufRead, line: &mut String) -> Result<Option<Value>, String> {
    line.clear();
    if input.read_line(line).map_err(io_error)? == 0 {
        return Ok(None);
    }
    serde_json::from_str(line)
        .map(Some)
        .map_err(|error| error.to_string())
}

fn write_json(output: &mut impl Write, value: Value) -> Result<(), String> {
    serde_json::to_writer(&mut *output, &value).map_err(|error| error.to_string())?;
    output
        .write_all(b"\n")
        .and_then(|_| output.flush())
        .map_err(io_error)
}

fn reply(result: Result<Value, String>) -> Value {
    match result {
        Ok(data) => json!({"ok": true, "data": data}),
        Err(error) => json!({"ok": false, "error": error}),
    }
}

fn capture(
    options: Value,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> Result<(), String> {
    let pid = pid(&options)?;
    let devices: BTreeMap<_, _> = devices(&options)?
        .into_iter()
        .map(|(name, number)| (number, name))
        .collect();
    let mut decoder = Decoder::default();
    let mut depth = QueueDepth::default();
    let mut features = Features::default();
    let mut stats = BTreeMap::<_, [u64; 4]>::new();
    for name in devices.values() {
        stats.insert(name.as_str(), [0; 4]);
    }
    let mut bytes = vec![0; CHUNK];
    let mut line = String::new();
    while let Some(command) = read_json(input, &mut line)? {
        if let Some(length) = command["bytes"].as_u64() {
            let length = usize::try_from(length).map_err(|_| "块轨迹数据包过大")?;
            let chunk = bytes.get_mut(..length).ok_or("块轨迹数据包过大")?;
            let cutoff = number(&command["cutoff"])?;
            input.read_exact(chunk).map_err(io_error)?;
            decoder.feed(chunk, |record| {
                record.add_depth(&mut depth);
                if let Some(name) = devices
                    .get(&record.device)
                    .filter(|_| record.issued(pid, cutoff))
                {
                    features.add(
                        record.stamp,
                        name,
                        record.sector,
                        u64::from(record.size),
                        record.read,
                    );
                    let values = stats.get_mut(name.as_str()).unwrap();
                    let index = if record.read { 0 } else { 2 };
                    values[index] += 1;
                    values[index + 1] += u64::from(record.size);
                }
            })?;
        } else if command["discard_pending"] == true {
            decoder.pending.clear();
        }
        let mut data = json!({"offset": decoder.offset, "pending": !decoder.pending.is_empty()});
        if command["snapshot"] == true {
            let queue = depth
                .snapshot(command["finished"] == true)
                .into_iter()
                .filter_map(|(number, value)| {
                    devices.get(&number).map(|name| (name.clone(), value))
                })
                .collect::<BTreeMap<_, _>>();
            let mut preview = features.snapshot();
            preview["queue_depth"] = json!(queue);
            let metrics = stats
                .iter()
                .map(|(name, values)| {
                    (
                        *name,
                        json!({
                            "read_count": values[0], "read_bytes": values[1],
                            "write_count": values[2], "write_bytes": values[3],
                        }),
                    )
                })
                .collect::<BTreeMap<_, _>>();
            data["features"] = preview;
            data["device_stats"] = json!(metrics);
        }
        write_json(output, reply(Ok(data)))?;
    }
    Ok(())
}

fn short_rows(mode: &str, input: &mut impl BufRead) -> Result<Value, String> {
    use std::fmt::Write as _;
    let mut line = String::new();
    let export = mode == "short_mqsim";
    let options = if export {
        read_json(input, &mut line)?.ok_or("缺少导出参数")?
    } else {
        Value::Null
    };
    let device = if export {
        string(&options["device"])?
    } else {
        ""
    };
    let mut origin = options["origin"].as_u64();
    let mut text = String::new();
    let mut features = Features::default();
    let mut counts = BTreeMap::<String, u64>::new();
    while let Some(row) = read_json(input, &mut line)? {
        let stamp = number(&row[0])?;
        let name = string(&row[2])?;
        let sector = number(&row[3])?;
        let sectors = number(&row[4])?;
        let read = row[5] == "R";
        if export {
            if device == name {
                let origin = *origin.get_or_insert(stamp);
                writeln!(
                    text,
                    "{} 0 {sector} {sectors} {}",
                    i128::from(stamp) - i128::from(origin),
                    u8::from(read)
                )
                .unwrap();
            }
        } else {
            let size = sectors.checked_mul(512).ok_or("无效的块轨迹数值")?;
            features.add(stamp, name, sector, size, read);
            *counts.entry(name.into()).or_default() += 1;
        }
    }
    if export {
        return if text.is_empty() {
            Err("该设备没有可导出的读写请求".into())
        } else {
            Ok(json!(text))
        };
    }
    let mut preview = features.snapshot();
    preview["devices"] = json!(counts);
    Ok(preview)
}

fn worker(mode: &str, input: &mut impl BufRead, output: &mut impl Write) -> Result<(), String> {
    let mut line = String::new();
    let result = match mode {
        "short_depth" => {
            let mut depth = QueueDepth::default();
            let mut records = RecordReader::new(input);
            while let Some(record) = records.next_record()? {
                record.add_depth(&mut depth);
            }
            Ok(json!(depth
                .snapshot(true)
                .into_iter()
                .map(|(device, value)| (device_name(device), value))
                .collect::<BTreeMap<_, _>>()))
        }
        "short_rows" | "short_mqsim" => short_rows(mode, input),
        "capture" | "export" | "fio" => {
            let options = read_json(input, &mut line)?.ok_or("缺少块轨迹参数")?;
            match mode {
                "capture" => return capture(options, input, output),
                "fio" => fio::from_source(options),
                _ => mqsim::export(
                    Path::new(string(&options["directory"])?),
                    options["raw"].as_str().map(Path::new),
                    devices(&options)?,
                    pid(&options)?,
                    options["cutoff"].as_u64().unwrap_or(0),
                    |offset, rows| write_json(output, json!({"progress": [offset, rows]})),
                ),
            }
        }
        _ => Err("不支持的原生块轨迹操作".into()),
    };
    write_json(output, reply(result))
}

pub(crate) fn run(mode: &str) -> Result<(), String> {
    let mut input = BufReader::new(io::stdin().lock());
    let mut output = io::stdout().lock();
    if let Err(error) = worker(mode, &mut input, &mut output) {
        write_json(&mut output, reply(Err(error)))?;
    }
    Ok(())
}

pub(super) use fio::from_source as fio_from_source;
pub(crate) use txt::export as export_txt;
