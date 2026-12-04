use serde_json::{json, Value};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap, HashMap};

const QUEUE: u8 = 1;
const REQUEUE: u8 = 6;
const ISSUE: u8 = 7;
const COMPLETE: u8 = 8;
const INSERT: u8 = 12;

const WINDOW_NS: u64 = 1_000_000_000;
const MAX_WINDOWS: u64 = 120;
const MAX_PENDING: usize = 32_768;
const REORDER_NS: u64 = 250_000_000;

type Request = (u64, u32, bool);
// Ingestion sequence preserves arrival order when timestamps are equal.
type Event = (u64, u64, u32, u8, Request);

#[derive(Default)]
pub(super) struct QueueDepth {
    pending: BinaryHeap<Reverse<Event>>,
    sequence: u64,
    latest: u64,
    devices: BTreeMap<u32, DeviceDepth>,
}

impl QueueDepth {
    pub(super) fn add(
        &mut self,
        stamp: u64,
        device: u32,
        code: u8,
        sector: u64,
        sectors: u32,
        read: bool,
    ) {
        self.latest = self.latest.max(stamp);
        self.sequence += 1;
        self.pending.push(Reverse((
            stamp,
            self.sequence,
            device,
            code,
            (sector, sectors, read),
        )));
        self.drain(self.latest.checked_sub(REORDER_NS));
    }

    fn drain(&mut self, cutoff: Option<u64>) {
        while self.pending.peek().is_some_and(|Reverse(event)| {
            self.pending.len() > MAX_PENDING || cutoff.is_some_and(|cutoff| event.0 <= cutoff)
        }) {
            let Reverse((stamp, _, device, code, request)) = self.pending.pop().unwrap();
            let depth = self.devices.entry(device).or_insert_with(|| DeviceDepth {
                origin: stamp,
                last: stamp,
                ..DeviceDepth::default()
            });
            if stamp < depth.last {
                depth.late += 1;
            } else {
                depth.add(stamp, code, request);
            }
        }
    }

    pub(super) fn snapshot(&mut self, finished: bool) -> BTreeMap<u32, Value> {
        if finished {
            self.drain(Some(self.latest));
        }
        self.devices
            .iter_mut()
            .filter_map(|(&device, depth)| depth.snapshot().map(|result| (device, result)))
            .collect()
    }
}

#[derive(Default)]
struct DeviceDepth {
    origin: u64,
    last: u64,
    starts: HashMap<u8, DepthSeries>,
    completions: u64,
    late: u64,
}

impl DeviceDepth {
    fn add(&mut self, stamp: u64, code: u8, request: Request) {
        self.last = stamp;
        let elapsed = stamp - self.origin;
        match code {
            ISSUE | INSERT | QUEUE => self
                .starts
                .entry(code)
                .or_insert_with(DepthSeries::new)
                .start(elapsed, request),
            COMPLETE => {
                self.completions += 1;
                for series in self.starts.values_mut() {
                    series.finish(elapsed, request, true);
                }
            }
            REQUEUE => {
                // A requeued request has left the driver.
                if let Some(series) = self.starts.get_mut(&ISSUE) {
                    series.finish(elapsed, request, false);
                }
            }
            _ => {}
        }
    }

    fn snapshot(&mut self) -> Option<Value> {
        let duration = self.last - self.origin;
        for (code, basis) in [(ISSUE, "D"), (INSERT, "I"), (QUEUE, "Q")] {
            let Some(series) = self.starts.get_mut(&code) else {
                continue;
            };
            series.advance(duration);
            if duration != 0 && series.matched != 0 {
                let mut area_sum = 0;
                let mut max_depth = 0;
                let windows: Vec<_> = series
                    .buckets
                    .iter()
                    .enumerate()
                    .map_while(|(index, &(area, peak))| {
                        let offset = index as u64 * series.width;
                        if offset >= duration {
                            return None;
                        }
                        area_sum += area;
                        max_depth = max_depth.max(peak);
                        Some(json!({
                            "seconds": offset as f64 / WINDOW_NS as f64,
                            "avg_qd": area as f64 / series.width.min(duration - offset) as f64,
                            "max_qd": peak,
                        }))
                    })
                    .collect();
                return Some(json!({
                    "basis": basis,
                    "window_seconds": series.width as f64 / WINDOW_NS as f64,
                    "avg_qd": area_sum as f64 / duration as f64,
                    "max_qd": max_depth,
                    "matched": series.matched,
                    "unmatched_starts": series.depth as u64 + series.overflow,
                    "unmatched_completions": self.completions - series.matched,
                    "late_events": self.late,
                    "windows": windows,
                }));
            }
            // Do not substitute queue measurements once dispatch events exist.
            if code == ISSUE {
                break;
            }
        }
        None
    }
}

struct DepthSeries {
    last: u64,
    width: u64,
    buckets: Vec<(u128, usize)>,
    pending: HashMap<Request, usize>,
    depth: usize,
    matched: u64,
    overflow: u64,
}

impl DepthSeries {
    fn new() -> Self {
        Self {
            last: 0,
            width: WINDOW_NS,
            buckets: Vec::new(),
            pending: HashMap::new(),
            depth: 0,
            matched: 0,
            overflow: 0,
        }
    }

    fn advance(&mut self, elapsed: u64) {
        while elapsed / self.width >= MAX_WINDOWS {
            self.buckets = self
                .buckets
                .chunks(2)
                .map(|pair| {
                    let (left_area, left_peak) = pair[0];
                    let (right_area, right_peak) = pair.get(1).copied().unwrap_or_default();
                    (left_area + right_area, left_peak.max(right_peak))
                })
                .collect();
            self.width *= 2;
        }
        self.buckets
            .resize((elapsed / self.width) as usize + 1, (0, 0));

        while self.last < elapsed {
            let index = (self.last / self.width) as usize;
            let span = (elapsed - self.last).min(self.width - self.last % self.width);
            let (area, peak) = &mut self.buckets[index];
            *area += self.depth as u128 * u128::from(span);
            *peak = (*peak).max(self.depth);
            self.last += span;
        }
    }

    fn start(&mut self, elapsed: u64, request: Request) {
        self.advance(elapsed);
        if self.depth == MAX_PENDING {
            self.overflow += 1;
        } else {
            *self.pending.entry(request).or_default() += 1;
            self.depth += 1;
        }
    }

    fn finish(&mut self, elapsed: u64, request: Request, completed: bool) {
        self.advance(elapsed);
        if let Some(count) = self.pending.get_mut(&request) {
            *count -= 1;
            if *count == 0 {
                self.pending.remove(&request);
            }
            self.depth -= 1;
            self.matched += u64::from(completed);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::QueueDepth;
    use serde_json::json;

    #[test]
    fn weighs_dispatch_depth_in_each_window_and_chooses_insert_without_dispatch() {
        let mut depth = QueueDepth::default();
        for (stamp, device, code, sector) in [
            (0, 1, 7, 10),
            (500_000_000, 1, 7, 20),
            (0, 2, 1, 10),
            (100_000_000, 2, 12, 10),
            (1_000_000_000, 1, 8, 10),
            (1_500_000_000, 1, 8, 20),
            (1_500_000_000, 2, 8, 10),
        ] {
            depth.add(stamp, device, code, sector, 8, true);
        }
        let result = depth.snapshot(true);
        assert_eq!(
            result.get(&1).map(|device| &device["basis"]),
            Some(&json!("D"))
        );
        let dispatch = &result[&1];
        assert_eq!(dispatch["avg_qd"], json!(4.0 / 3.0));
        assert_eq!(dispatch["max_qd"], 2);
        assert_eq!(
            dispatch["windows"],
            json!([
                {"seconds": 0.0, "avg_qd": 1.5, "max_qd": 2},
                {"seconds": 1.0, "avg_qd": 1.0, "max_qd": 1},
            ]),
        );
        assert_eq!(result[&2]["basis"], "I");
        assert_eq!(result[&2]["matched"], 1);
    }

    #[test]
    fn matches_all_request_fields_and_stops_counting_dispatches_on_requeue() {
        let mut depth = QueueDepth::default();
        for (stamp, code, sectors, read) in [
            (0, 1, 8, true),
            (100, 7, 8, true),
            (200, 6, 8, true),
            (300, 7, 8, true),
            (400, 8, 8, true),
            (500, 8, 16, true),
            (600, 8, 8, false),
            (900, 8, 8, true),
            (20, 1, 8, true),
        ] {
            depth.add(stamp * 1_000_000, 1, code, 10, sectors, read);
        }

        let live = depth.snapshot(false);
        assert_eq!(
            live.get(&1).map(|device| &device["avg_qd"]),
            Some(&json!(1.0 / 3.0))
        );
        assert_eq!(live[&1]["unmatched_completions"], 2);

        let finished = depth.snapshot(true);
        assert_eq!(finished[&1]["avg_qd"], json!(2.0 / 9.0));
        assert_eq!(finished[&1]["matched"], 1);
        assert_eq!(finished[&1]["max_qd"], 1);
        assert_eq!(finished[&1]["unmatched_starts"], 0);
        assert_eq!(finished[&1]["late_events"], 1);
        assert_eq!(finished[&1]["unmatched_completions"], 3);
    }

    #[test]
    fn doubles_windows_for_a_long_queue_only_trace() {
        let mut depth = QueueDepth::default();
        depth.add(0, 2, 1, 0, 8, true);
        depth.add(240_000_000_000, 2, 8, 0, 8, true);

        let finished = depth.snapshot(true);
        assert_eq!(
            finished.get(&2).map(|device| &device["basis"]),
            Some(&json!("Q"))
        );
        assert_eq!(finished[&2]["window_seconds"], 4.0);
        assert_eq!(finished[&2]["avg_qd"], 1.0);
        assert_eq!(finished[&2]["max_qd"], 1);
        assert_eq!(finished[&2]["windows"].as_array().unwrap().len(), 60);
    }

    #[test]
    fn dispatch_data_prevents_fallback_when_no_dispatch_matches() {
        let mut depth = QueueDepth::default();
        depth.add(0, 2, 12, 10, 8, true);
        depth.add(500_000_000, 2, 8, 10, 8, true);
        depth.add(0, 1, 12, 10, 8, true);
        depth.add(100_000_000, 1, 7, 20, 8, true);
        depth.add(500_000_000, 1, 8, 10, 8, true);
        let result = depth.snapshot(true);
        assert_eq!(
            result.get(&2).map(|device| &device["basis"]),
            Some(&json!("I"))
        );
        assert!(!result.contains_key(&1));
    }

    #[test]
    fn bounds_pending_dispatches_even_for_the_same_request() {
        let mut depth = QueueDepth::default();
        for _ in 0..32_769 {
            depth.add(0, 1, 7, 10, 8, true);
        }
        depth.add(1, 1, 8, 10, 8, true);
        depth.add(2, 1, 8, 10, 8, true);

        let result = depth.snapshot(true);
        assert_eq!(
            result.get(&1).map(|device| &device["max_qd"]),
            Some(&json!(32_768))
        );
        assert_eq!(result[&1]["matched"], 2);
        assert_eq!(result[&1]["unmatched_starts"], 32_767);
    }
}
