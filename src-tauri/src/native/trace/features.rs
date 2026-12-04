use serde_json::{json, Value};
use std::collections::BTreeMap;

// The previous sampler used CPython Random(0). Keep the same reservoir for
// existing traces, including its getrandbits-based rejection sampling.
struct SampleRandom {
    words: [u32; 624],
    index: usize,
}

impl Default for SampleRandom {
    fn default() -> Self {
        let mut words = [0u32; 624];
        words[0] = 19_650_218;
        for i in 1..624 {
            let previous = words[i - 1];
            words[i] = (previous ^ previous >> 30)
                .wrapping_mul(1_812_433_253)
                .wrapping_add(i as u32);
        }
        let mut i = 1;
        for _ in 0..624 {
            let previous = words[i - 1];
            words[i] ^= (previous ^ previous >> 30).wrapping_mul(1_664_525);
            i += 1;
            if i == 624 {
                words[0] = words[623];
                i = 1;
            }
        }
        for _ in 0..623 {
            let previous = words[i - 1];
            words[i] = (words[i] ^ (previous ^ previous >> 30).wrapping_mul(1_566_083_941))
                .wrapping_sub(i as u32);
            i += 1;
            if i == 624 {
                words[0] = words[623];
                i = 1;
            }
        }
        words[0] = 0x8000_0000;
        Self { words, index: 624 }
    }
}

impl SampleRandom {
    fn next(&mut self) -> u32 {
        if self.index == self.words.len() {
            for i in 0..624 {
                let word =
                    (self.words[i] & 0x8000_0000) | (self.words[(i + 1) % 624] & 0x7fff_ffff);
                self.words[i] = self.words[(i + 397) % 624]
                    ^ (word >> 1)
                    ^ if word & 1 != 0 { 0x9908_b0df } else { 0 };
            }
            self.index = 0;
        }
        let mut word = self.words[self.index];
        self.index += 1;
        word ^= word >> 11;
        word ^= (word << 7) & 0x9d2c_5680;
        word ^= (word << 15) & 0xefc6_0000;
        word ^ (word >> 18)
    }

    fn below(&mut self, limit: u64) -> u64 {
        let bits = 64 - limit.leading_zeros();
        loop {
            let low = self.next();
            let value = if bits <= 32 {
                u64::from(low >> (32 - bits))
            } else {
                u64::from(low) | (u64::from(self.next() >> (64 - bits)) << 32)
            };
            if value < limit {
                return value;
            }
        }
    }
}

#[derive(Default)]
struct Series {
    reads: u64,
    writes: u64,
    sizes: [u64; 4],
    lba: Vec<Value>,
    sampler: SampleRandom,
}

impl Series {
    fn add(&mut self, seconds: f64, device: &str, sector: u64, size: u64, read: bool) {
        self.reads += u64::from(read);
        self.writes += u64::from(!read);
        self.sizes[match size {
            ..=4096 => 0,
            ..=16384 => 1,
            ..=65535 => 2,
            _ => 3,
        }] += 1;
        let index = if self.lba.len() < 128 {
            self.lba.len()
        } else {
            let index = self.sampler.below(self.reads + self.writes);
            if index >= 128 {
                return;
            }
            index as usize
        };
        let point = json!({"seconds": seconds, "device": device, "sector": sector.to_string(), "read": read});
        if index == self.lba.len() {
            self.lba.push(point);
        } else {
            self.lba[index] = point;
        }
    }

    fn snapshot(&self) -> Value {
        json!({"reads": self.reads, "writes": self.writes, "sizes": self.sizes, "lba": self.lba})
    }
}

#[derive(Default)]
pub(super) struct Features {
    origin: Option<u64>,
    overall: Series,
    devices: BTreeMap<String, Series>,
}

impl Features {
    pub(super) fn add(&mut self, stamp: u64, device: &str, sector: u64, size: u64, read: bool) {
        let origin = *self.origin.get_or_insert(stamp);
        let seconds = stamp.saturating_sub(origin) as f64 / 1e9;
        self.overall.add(seconds, device, sector, size, read);
        if let Some(series) = self.devices.get_mut(device) {
            series.add(seconds, device, sector, size, read);
        } else {
            let mut series = Series::default();
            series.add(seconds, device, sector, size, read);
            self.devices.insert(device.into(), series);
        }
    }

    pub(super) fn snapshot(&self) -> Value {
        let mut result = self.overall.snapshot();
        result["device_features"] = json!(self
            .devices
            .iter()
            .map(|(device, series)| (device, series.snapshot()))
            .collect::<BTreeMap<_, _>>());
        result
    }
}
