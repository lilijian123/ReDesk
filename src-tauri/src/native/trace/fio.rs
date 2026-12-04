use super::{io_error, number32, pid, string, QueueDepth, RecordReader, MAX_PENDING, REORDER_NS};
use serde_json::{json, Value};
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap},
    fmt::Write,
    fs::File,
    io::Read,
    path::Path,
};

#[derive(Default)]
struct Sizes {
    positions: HashMap<u32, usize>,
    counts: Vec<(u32, u64)>,
}

impl Sizes {
    fn add(&mut self, size: u32, count: u64) {
        let index = *self.positions.entry(size).or_insert(self.counts.len());
        if index == self.counts.len() {
            self.counts.push((size, count));
        } else {
            self.counts[index].1 += count;
        }
    }

    fn most_common(mut self) -> Vec<(u32, u64)> {
        // Python Counter retains the first occurrence when counts tie.
        self.counts.sort_by_key(|&(_, count)| Reverse(count));
        self.counts.truncate(6);
        self.counts
    }
}

#[derive(Default)]
struct Sequence {
    pending: BinaryHeap<Reverse<(u64, u64, u64, u32)>>,
    latest: u64,
    last: Option<u64>,
    previous_end: Option<u64>,
    sequential: u64,
    pairs: u64,
    late: u64,
}

impl Sequence {
    fn drain(&mut self, watermark: Option<u64>) {
        while let Some(&Reverse((stamp, _, sector, size))) = self.pending.peek() {
            if !watermark.is_some_and(|limit| stamp <= limit) && self.pending.len() <= MAX_PENDING {
                break;
            }
            self.pending.pop();
            if self.last.is_some_and(|last| stamp < last) {
                self.late += 1;
                self.previous_end = None;
                continue;
            }
            if let Some(previous_end) = self.previous_end {
                self.pairs += 1;
                self.sequential += u64::from(sector == previous_end);
            }
            self.last = Some(stamp);
            self.previous_end = sector.checked_add(u64::from(size / 512));
        }
    }
}

fn profile(source: &Value) -> Result<Value, String> {
    let device = number32(&source["device_number"])?;
    let pid = pid(source)?;
    let cutoff = source["cutoff"].as_u64().unwrap_or(0);
    let mut records = RecordReader::new(File::open(string(&source["raw"])?).map_err(io_error)?);
    let mut depth = QueueDepth::default();
    let mut sizes = Sizes::default();
    let mut sequence = Sequence::default();
    let mut reads = 0u64;
    let mut writes = 0u64;
    let measured = &source["depth"];
    while let Some(record) = records.next_record()? {
        if record.device != device {
            continue;
        }
        if measured.is_null() {
            record.add_depth(&mut depth);
        }
        if !record.issued(pid, cutoff) {
            continue;
        }
        sizes.add(record.size, 1);
        reads += u64::from(record.read);
        writes += u64::from(!record.read);
        sequence.latest = sequence.latest.max(record.stamp);
        sequence.pending.push(Reverse((
            record.stamp,
            record.offset,
            record.sector,
            record.size,
        )));
        sequence.drain(sequence.latest.checked_sub(REORDER_NS));
    }
    sequence.drain(Some(sequence.latest));
    let requests = reads + writes;
    if requests == 0 {
        return Err("所选设备没有可用于 fio 的读写请求".into());
    }
    let computed;
    let measured = if measured.is_null() {
        computed = depth.snapshot(true).remove(&device).unwrap_or(Value::Null);
        &computed
    } else {
        measured
    };

    let average = measured["avg_qd"].as_f64();
    let sequential_percent =
        (sequence.pairs != 0).then(|| sequence.sequential as f64 / sequence.pairs as f64 * 100.0);
    let mut aligned = Sizes::default();
    for &(size, count) in &sizes.counts {
        aligned.add(size.min(1024 * 1024).div_ceil(4096) * 4096, count);
    }
    let typical = aligned.most_common();
    let total: u64 = typical.iter().map(|&(_, count)| count).sum();
    let mut shares: Vec<_> = typical
        .iter()
        .map(|&(_, count)| count * 100 / total)
        .collect();
    let remainder = 100 - shares.iter().sum::<u64>();
    let mut indices: Vec<_> = (0..typical.len()).collect();
    indices.sort_by_key(|&i| Reverse(typical[i].1 * 100 % total));
    for index in indices.into_iter().take(remainder as usize) {
        shares[index] += 1;
    }
    let block_sizes: Vec<_> = sizes
        .most_common()
        .into_iter()
        .map(|(size, count)| json!({"bytes": size, "requests": count}))
        .collect();
    let fio_block_sizes: Vec<_> = typical
        .into_iter()
        .zip(shares)
        .filter(|&(_, share)| share != 0)
        .map(|((size, _), share)| json!({"bytes": size, "percent": share}))
        .collect();
    let read_percent = reads as f64 / requests as f64 * 100.0;
    let mix = read_percent.round_ties_even() as u64;
    let (rw, mix) = match (reads > 0, writes > 0) {
        (true, true) => ("randrw", mix.clamp(1, 99)),
        (true, false) => ("randread", mix),
        _ => ("randwrite", mix),
    };

    Ok(json!({
        "device": source["device"],
        "requests": requests, "read_percent": read_percent, "rwmixread": mix,
        "rw": rw, "sequential_percent": sequential_percent,
        "percentage_random": (100.0 - sequential_percent.unwrap_or(0.0)).round_ties_even() as u64,
        "compared_pairs": sequence.pairs, "late_requests": sequence.late,
        "block_sizes": block_sizes, "fio_block_sizes": fio_block_sizes,
        "avg_iodepth": average, "depth_basis": measured["basis"],
        "iodepth": average.map_or(1, |depth| depth.round_ties_even().clamp(1.0, 128.0) as u64),
        "size_bytes": 1024u64.pow(3), "runtime_seconds": 30,
    }))
}

fn render(profile: &Value, directory: &str) -> Result<String, String> {
    if !Path::new(directory).is_absolute()
        || directory.trim() != directory
        || directory.contains(['\r', '\n', '\0', ':', ';', '$', '#', '\\'])
    {
        return Err("测试目录需为绝对路径，不能包含 fio 配置分隔符".into());
    }
    let mut random = [0u8; 16];
    File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut random))
        .map_err(io_error)?;
    random[6] = (random[6] & 0x0f) | 0x40;
    random[8] = (random[8] & 0x3f) | 0x80;
    let mut suffix = String::new();
    for byte in random {
        write!(suffix, "{byte:02x}").unwrap();
    }
    let split = profile["fio_block_sizes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| format!("{}/{}", entry["bytes"], entry["percent"]))
        .collect::<Vec<_>>()
        .join(":");
    let rw = profile["rw"].as_str().unwrap();
    let mut text = format!(
        "[global]\nioengine=libaio\ndirect=1\nnumjobs=1\ndirectory={directory}\n\
         filename_format=redesk-fio-{suffix}.$jobnum.$filenum\nrw={rw}\n\
         percentage_random={}\nbssplit={split}\niodepth={}\nsize={}\nruntime={}\n\
         time_based=1\nunlink=1\ngroup_reporting=1\n",
        profile["percentage_random"],
        profile["iodepth"],
        profile["size_bytes"],
        profile["runtime_seconds"],
    );
    if rw == "randrw" {
        writeln!(text, "rwmixread={}", profile["rwmixread"]).unwrap();
    }
    text.push_str("\n[redesk-workload]\n");
    Ok(text)
}

pub(in crate::native) fn from_source(source: Value) -> Result<Value, String> {
    let profile = profile(&source)?;
    if let Some(directory) = source["directory"].as_str() {
        return render(&profile, directory).map(Value::String);
    }
    Ok(profile)
}
