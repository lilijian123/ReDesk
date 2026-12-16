//! One 60-second RSS history per live (PID, boot-relative creation time).
use super::process_query::Snapshot;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::sync::OnceLock;

pub(super) type Key = (i32, f64);

#[derive(Serialize)]
pub(super) struct Sample {
    pub pid: i32,
    pub created: f64,
    pub name: String,
    pub rss: Option<u64>,
    pub parent_pid: i32,
}

impl Sample {
    pub fn key(&self) -> Key {
        (self.pid, self.created)
    }
}

pub(super) struct Reading {
    pub sample: Sample,
    pub parent: Option<usize>,
    pub delta: Option<i64>,
    pub seconds: f64,
    pub folded: OnceLock<String>,
}

struct Track {
    created: f64,
    points: VecDeque<(f64, u64)>,
}

#[derive(Default)]
pub(super) struct History(HashMap<i32, Track>);

impl History {
    pub fn update(&mut self, meta: Value, samples: Vec<Sample>) -> Snapshot {
        let now = meta["sample_at"].as_f64().expect("monotonic sample clock");
        let by_pid: HashMap<_, _> = samples
            .iter()
            .enumerate()
            .map(|(i, row)| (row.pid, i))
            .collect();
        self.0.retain(|pid, track| {
            by_pid
                .get(pid)
                .is_some_and(|&i| samples[i].created == track.created)
        });
        let mut rows: Vec<_> = samples
            .into_iter()
            .map(|sample| {
                let track = self.0.entry(sample.pid).or_insert_with(|| Track {
                    created: sample.created,
                    points: VecDeque::new(),
                });
                let (delta, seconds) = if let Some(rss) = sample.rss {
                    let points = &mut track.points;
                    points.push_back((now, rss));
                    // Keep the observation at, or immediately preceding, the cutoff.
                    while points.len() > 122 || points.get(1).is_some_and(|p| p.0 <= now - 60.0) {
                        points.pop_front();
                    }
                    let (at, baseline) = points[0];
                    (Some(rss as i64 - baseline as i64), (now - at).max(0.0))
                } else {
                    (None, 0.0)
                };
                Reading {
                    sample,
                    delta,
                    seconds,
                    parent: None,
                    folded: OnceLock::new(),
                }
            })
            .collect();
        for i in 0..rows.len() {
            let sample = &rows[i].sample;
            rows[i].parent = by_pid
                .get(&sample.parent_pid)
                .copied()
                .filter(|&p| p != i && rows[p].sample.created <= sample.created);
        }
        Snapshot::new(meta, rows, by_pid)
    }

    pub fn points(&self, (pid, created): Key) -> Option<&VecDeque<(f64, u64)>> {
        self.0
            .get(&pid)
            .filter(|track| track.created == created)
            .map(|track| &track.points)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rolling_delta_preserves_unreadable_gaps_but_not_reused_or_vanished_pids() {
        let mut history = History::default();
        let mut tick = |at: f64, created: f64, rss: Option<u64>| {
            history
                .update(
                    json!({"sample_at": at}),
                    vec![Sample {
                        pid: 7,
                        name: "worker".into(),
                        created,
                        rss,
                        parent_pid: 0,
                    }],
                )
                .query(&json!({}))
                .unwrap()["rows"][0]
                .take()
        };
        assert_eq!(tick(0., 1., Some(100))["delta"], 0);
        assert_eq!(tick(4., 1., Some(80))["delta"], -20);
        assert_eq!(tick(6., 1., None)["delta"], Value::Null);
        let early = tick(63., 1., Some(110));
        assert_eq!(
            (early["delta"].as_i64(), early["seconds"].as_f64()),
            (Some(10), Some(63.))
        );
        assert_eq!(tick(64., 1., Some(90))["delta"], 10);
        let reused = tick(65., 2., Some(500));
        assert_eq!(reused["delta"], 0);
        assert!(history.points((7, 1.)).is_none());
        assert_eq!(history.points((7, 2.)).unwrap().len(), 1);
        history.update(json!({"sample_at":66.}), vec![]);
        assert!(history.points((7, 2.)).is_none());
    }
}
