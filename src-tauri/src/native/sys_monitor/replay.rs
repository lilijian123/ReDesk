use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

const SIDE: f64 = 60.0;
const FRAMES: usize = 180;
const EVENTS: usize = 20;
const WRITER_INTERVAL: f64 = 5.0;

#[derive(Clone, Serialize)]
pub(super) struct Writer {
    pid: i32,
    created: f64,
    name: String,
    bytes: u64,
}

pub(super) type Counter = (i32, u64, f64, String, u64);

#[derive(Clone, Serialize)]
struct Frame {
    #[serde(skip)]
    at: f64,
    timestamp: f64,
    memory: Option<f64>,
    io: Option<f64>,
    writers: Vec<Writer>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Suspect {
    key: (i32, f64),
    name: String,
    path_count: usize,
    evidence: String,
    write_bytes: Option<u64>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Growth {
    id: String,
    path: String,
    ended_at: f64,
    #[serde(skip_serializing)]
    ended_mono: f64,
    growth_bytes: u64,
    suspects: Vec<Suspect>,
}

#[derive(Serialize)]
struct Incident {
    id: String,
    kind: &'static str,
    timestamp: f64,
    #[serde(skip)]
    at: f64,
    growth: Option<Growth>,
    samples: Vec<Frame>,
    pending: bool,
}

#[derive(Default)]
pub(super) struct Replay {
    recent: VecDeque<Frame>,
    events: VecDeque<Incident>,
    last_writes: HashMap<(i32, u64), u64>,
    last_io: Option<f64>,
    writers: Vec<Writer>,
    elevated: u8,
    latched: bool,
    growth_seen: VecDeque<String>,
    sequence: u64,
}

impl Replay {
    pub(super) fn needs_counters(&self, at: f64) -> bool {
        self.last_io
            .is_none_or(|prior| at - prior >= WRITER_INTERVAL)
    }

    pub(super) fn tick(
        &mut self,
        at: f64,
        timestamp: f64,
        memory: Option<f64>,
        io: Option<f64>,
        counters: Option<Vec<Counter>>,
    ) {
        if let Some(counters) = counters {
            let current: HashMap<_, _> =
                counters.iter().map(|row| ((row.0, row.1), row.4)).collect();
            let baseline_valid = self
                .last_io
                .is_some_and(|before| at - before <= 2.0 * WRITER_INTERVAL);
            let mut writers: Vec<_> = counters
                .into_iter()
                .filter_map(|(pid, ticks, created, name, written)| {
                    let prev = *self.last_writes.get(&(pid, ticks))?;
                    let bytes = written.checked_sub(prev)?;
                    (baseline_valid && bytes > 0).then_some(Writer {
                        pid,
                        created,
                        name,
                        bytes,
                    })
                })
                .collect();
            writers.sort_unstable_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.pid.cmp(&b.pid)));
            writers.truncate(3);
            self.writers = writers;
            self.last_writes = current;
            self.last_io = Some(at);
        }
        let writers = if self
            .last_io
            .is_some_and(|previous| at - previous < 2.0 * WRITER_INTERVAL)
        {
            self.writers.clone()
        } else {
            vec![]
        };
        let frame = Frame {
            at,
            timestamp,
            memory,
            io,
            writers,
        };
        self.recent.push_back(frame.clone());
        while self.recent.len() > FRAMES
            || self.recent.front().is_some_and(|f| at - f.at > 2.0 * SIDE)
        {
            self.recent.pop_front();
        }
        for incident in &mut self.events {
            if !incident.pending {
                continue;
            }
            if at <= incident.at + SIDE && incident.samples.len() < FRAMES {
                incident.samples.push(frame.clone());
            }
            if at >= incident.at + SIDE {
                incident.pending = false;
            }
        }
        if let Some(psi) = memory {
            if psi >= 10.0 {
                self.elevated = self.elevated.saturating_add(1);
                if self.elevated >= 3 && !self.latched {
                    self.latched = true;
                    self.add("memory", timestamp, at, None);
                }
            } else {
                self.elevated = 0;
                if psi < 7.0 {
                    self.latched = false;
                }
            }
        } else {
            self.elevated = 0;
        }
    }

    pub(super) fn growth(&mut self, mut marker: Growth) {
        if self.growth_seen.contains(&marker.id)
            || !marker.ended_at.is_finite()
            || marker.id.len() > 64
            || marker.path.len() > 4096
            || marker.growth_bytes == 0
        {
            return;
        }
        let Some(latest) = self.recent.back() else {
            return;
        };
        let delta = latest.at - marker.ended_mono;
        if !(-5.0..=SIDE).contains(&delta) {
            return;
        }
        let at = marker.ended_mono;
        // Persisted directory events from a prior desktop run are not
        // presented as recorded incidents without a corresponding live sample.
        if self.recent.front().is_none_or(|first| first.at > at) {
            return;
        }
        marker
            .suspects
            .retain(|s| s.evidence == "trace" || s.evidence == "io");
        marker.suspects.truncate(3);
        self.growth_seen.push_back(marker.id.clone());
        if self.growth_seen.len() > 64 {
            self.growth_seen.pop_front();
        }
        self.add("directory", marker.ended_at, at, Some(marker));
    }

    fn add(&mut self, kind: &'static str, timestamp: f64, at: f64, growth: Option<Growth>) {
        self.sequence += 1;
        let samples = self
            .recent
            .iter()
            .filter(|sample| (sample.at - at).abs() <= SIDE)
            .cloned()
            .collect();
        let pending = self.recent.back().is_some_and(|frame| frame.at < at + SIDE);
        self.events.push_front(Incident {
            id: format!("incident-{}", self.sequence),
            kind,
            timestamp,
            at,
            growth,
            samples,
            pending,
        });
        if self.events.len() > EVENTS {
            self.events.pop_back();
        }
    }

    pub(super) fn payload(&self) -> serde_json::Value {
        serde_json::json!({"supported": true, "events": self.events})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sustained_pressure_has_one_pre_post_window_until_rearmed() {
        let mut replay = Replay::default();
        for at in 0..145 {
            let pressure = if (70..140).contains(&at) { 12.0 } else { 2.0 };
            replay.tick(at as f64, 500.0 + at as f64, Some(pressure), None, None);
        }
        assert_eq!(replay.events.len(), 1);
        let event = &replay.events[0];
        assert!(!event.pending);
        assert_eq!(
            (event.samples[0].at, event.samples.last().unwrap().at),
            (12.0, 132.0)
        );
        for at in 145..150 {
            replay.tick(at as f64, 500.0 + at as f64, Some(10.0), None, None);
        }
        assert_eq!(replay.events.len(), 2);
    }

    #[test]
    fn growth_retains_evidence_and_counter_deltas_do_not_cross_reused_pid() {
        let mut replay = Replay::default();
        replay.tick(
            10.0,
            510.0,
            None,
            None,
            Some(vec![(1, 88, 250.0, "old".into(), 500)]),
        );
        replay.tick(
            15.0,
            515.0,
            None,
            Some(2.0),
            Some(vec![(1, 89, 280.0, "new".into(), 800)]),
        );
        assert!(replay.recent.back().unwrap().writers.is_empty());
        replay.tick(
            20.0,
            520.0,
            None,
            Some(2.0),
            Some(vec![(1, 89, 280.0, "new".into(), 1000)]),
        );
        assert_eq!(replay.recent.back().unwrap().writers[0].bytes, 200);
        let marker = Growth {
            id: "grow".into(),
            path: "/tmp/demo".into(),
            ended_at: 515.0,
            ended_mono: 15.0,
            growth_bytes: 800,
            suspects: vec![Suspect {
                key: (1, 280.0),
                name: "new".into(),
                path_count: 2,
                evidence: "trace".into(),
                write_bytes: None,
            }],
        };
        replay.growth(marker.clone());
        replay.growth(marker);
        assert_eq!(replay.events.len(), 1);
        assert_eq!(
            replay.events[0].growth.as_ref().unwrap().suspects[0].evidence,
            "trace"
        );
        assert_eq!(replay.events[0].samples.len(), 3);
    }
}
