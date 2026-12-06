use super::control::Key;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

pub(super) const WINDOW_SECONDS: u64 = 30;
pub(super) const SYSTEM_PSI: &str = "/proc/pressure/memory";

#[derive(Clone, Copy, Debug, Serialize)]
pub(super) struct PsiLine {
    pub avg10: f64,
    pub total_us: u64,
}

#[derive(Clone, Copy, Debug, Serialize)]
pub(super) struct Psi {
    pub some: PsiLine,
    pub full: PsiLine,
}

fn parse_psi(text: &str) -> Option<Psi> {
    let read = |name| {
        let fields = text.lines().find_map(|line| {
            let (label, fields) = line.split_once(' ')?;
            (label == name).then_some(fields)
        })?;
        let field = |prefix| {
            fields
                .split_whitespace()
                .find_map(|part| part.strip_prefix(prefix))
        };
        let avg10 = field("avg10=")?.parse().ok()?;
        let total_us = field("total=")?.parse().ok()?;
        (0.0..=100.0)
            .contains(&avg10)
            .then_some(PsiLine { avg10, total_us })
    };
    Some(Psi {
        some: read("some")?,
        full: read("full")?,
    })
}

pub(super) fn read_psi(path: impl AsRef<Path>) -> Option<Psi> {
    parse_psi(&fs::read_to_string(path).ok()?)
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
struct Events {
    high: u64,
    max: u64,
    oom: u64,
}

impl Events {
    fn parse(text: &str) -> Option<Self> {
        let read = |name| {
            text.lines()
                .find_map(|line| {
                    let (label, value) = line.split_once(' ')?;
                    (label == name).then_some(value)
                })?
                .trim()
                .parse()
                .ok()
        };
        Some(Self {
            high: read("high")?,
            max: read("max")?,
            oom: read("oom")?,
        })
    }

    fn since(self, first: Self) -> Option<Self> {
        Some(Self {
            high: self.high.checked_sub(first.high)?,
            max: self.max.checked_sub(first.max)?,
            oom: self.oom.checked_sub(first.oom)?,
        })
    }
}

#[derive(Clone, Copy, Serialize)]
pub(super) struct GroupSample {
    events: Option<Events>,
    psi: Option<Psi>,
}

impl GroupSample {
    pub fn read(path: &Path) -> Self {
        Self {
            events: fs::read_to_string(path.join("memory.events"))
                .ok()
                .and_then(|text| Events::parse(&text)),
            psi: read_psi(path.join("memory.pressure")),
        }
    }
}

#[derive(Serialize)]
pub(super) struct Effect {
    pub id: u64,
    pub key: Key,
    pub name: String,
    pub group: PathBuf,
    pub before_high: String,
    pub high_bytes: u64,
    pub trigger_some: f64,
    pub started_at: f64,
    pub restored_at: Option<f64>,
    pub restore_reason: Option<String>,
    pub restored_high: Option<String>,
    pub first_high_at: Option<f64>,
    pub system_start: Option<Psi>,
    pub system_latest: Option<Psi>,
    pub group_start: GroupSample,
    pub group_latest: GroupSample,
    events_delta: Option<Events>,
}

impl Effect {
    pub fn sample(&mut self, now: f64, system: Option<Psi>) -> Option<u64> {
        let latest = GroupSample::read(&self.group);
        let increment = latest
            .events
            .zip(self.group_latest.events)
            .and_then(|(latest, previous)| latest.since(previous))
            .map(|delta| delta.high);
        self.update(now, system, latest);
        increment
    }

    fn update(&mut self, now: f64, system: Option<Psi>, latest: GroupSample) {
        self.events_delta = latest
            .events
            .zip(self.group_start.events)
            .and_then(|(end, start)| end.since(start));
        if self.first_high_at.is_none() && self.events_delta.is_some_and(|delta| delta.high > 0) {
            self.first_high_at = Some(now);
        }
        self.system_latest = system;
        self.group_latest = latest;
    }

    pub fn new_id(&mut self, id: u64) {
        self.id = id;
    }

    pub fn with_baseline(
        key: Key,
        name: String,
        group: PathBuf,
        before_high: String,
        high_bytes: u64,
        started_at: f64,
        trigger_some: f64,
        group_start: GroupSample,
        system: Option<Psi>,
    ) -> Self {
        Self {
            id: 0,
            key,
            name,
            group,
            before_high,
            high_bytes,
            trigger_some,
            started_at,
            restored_at: None,
            restore_reason: None,
            restored_high: None,
            first_high_at: None,
            system_start: system,
            system_latest: system,
            group_start,
            group_latest: group_start,
            events_delta: group_start.events.and_then(|events| events.since(events)),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(super) struct Foreground {
    pub key: Key,
    pub path: PathBuf,
    pub device: u64,
    pub inode: u64,
}

#[derive(Clone, Copy, PartialEq, serde::Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Phase {
    Baseline,
    Enabled,
}

#[derive(Clone, Copy)]
struct PsiWindow {
    first: Psi,
    last: Psi,
    sums: [f64; 2],
    count: u32,
}

impl PsiWindow {
    fn new(first: Psi) -> Self {
        Self {
            first,
            last: first,
            sums: [first.some.avg10, first.full.avg10],
            count: 1,
        }
    }

    fn add(&mut self, sample: Psi) {
        self.sums[0] += sample.some.avg10;
        self.sums[1] += sample.full.avg10;
        self.count += 1;
        self.last = sample;
    }

    fn result(self) -> Option<Metrics> {
        Some(Metrics {
            some_avg10: self.sums[0] / f64::from(self.count),
            full_avg10: self.sums[1] / f64::from(self.count),
            some_stall_us: self
                .last
                .some
                .total_us
                .checked_sub(self.first.some.total_us)?,
            full_stall_us: self
                .last
                .full
                .total_us
                .checked_sub(self.first.full.total_us)?,
        })
    }
}

#[derive(Serialize)]
struct Metrics {
    some_avg10: f64,
    full_avg10: f64,
    some_stall_us: u64,
    full_stall_us: u64,
}

fn reduction(before: &Metrics, after: &Metrics) -> Value {
    json!({
        "some_avg10": before.some_avg10 - after.some_avg10,
        "full_avg10": before.full_avg10 - after.full_avg10,
        "some_stall_us": i128::from(before.some_stall_us) - i128::from(after.some_stall_us),
        "full_stall_us": i128::from(before.full_stall_us) - i128::from(after.full_stall_us),
    })
}

struct Recording {
    phase: Phase,
    policy: Value,
    start: Instant,
    started_at: f64,
    system: PsiWindow,
    foreground: Option<Foreground>,
    foreground_psi: Option<PsiWindow>,
    high: Option<u64>,
}

#[derive(Serialize)]
struct ResultWindow {
    #[serde(skip)]
    policy: Value,
    started_at: f64,
    duration_seconds: f64,
    system: Metrics,
    foreground: Option<Foreground>,
    foreground_psi: Option<Metrics>,
    guard_high: Option<u64>,
}

#[derive(Default)]
pub(super) struct Diagnostics {
    next_id: u64,
    pub active: Option<Effect>,
    recent: VecDeque<Effect>,
    recording: Option<Recording>,
    baseline: Option<ResultWindow>,
    enabled: Option<ResultWindow>,
    error: String,
}

impl Diagnostics {
    pub fn apply(&mut self, mut effect: Effect) {
        self.next_id += 1;
        effect.new_id(self.next_id);
        self.active = Some(effect);
    }

    pub fn observe_effect(&mut self, now: f64, system: Option<Psi>) {
        if let Some(effect) = &mut self.active {
            let count = effect.sample(now, system);
            if let Some(recording) = &mut self.recording {
                recording.high = recording
                    .high
                    .zip(count)
                    .map(|(total, increment)| total.saturating_add(increment));
            }
        }
    }

    pub fn restore(&mut self, now: f64, reason: &str, restored_high: Option<String>) {
        if let Some(mut effect) = self.active.take() {
            effect.restored_at = Some(now);
            effect.restore_reason = Some(reason.into());
            effect.restored_high = restored_high;
            self.recent.push_back(effect);
            if self.recent.len() > 12 {
                self.recent.pop_front();
            }
        }
    }

    pub fn cancel(&mut self, reason: &str) {
        if self.recording.take().is_some() {
            self.error = reason.into();
        }
    }

    pub fn start(
        &mut self,
        phase: Phase,
        policy: Value,
        now: f64,
        foreground: Option<Foreground>,
    ) -> Result<(), String> {
        if self.recording.is_some() {
            return Err("已有对照窗口正在记录".into());
        }
        if phase == Phase::Enabled {
            let baseline = self.baseline.as_ref().ok_or("请先记录护栏关闭窗口")?;
            if baseline.foreground != foreground {
                return Err("前台进程或 cgroup 已变化，请重新记录关闭窗口".into());
            }
            if baseline.policy != policy {
                return Err("护栏策略已变化，请重新记录关闭窗口".into());
            }
        }
        let system = read_psi(SYSTEM_PSI).ok_or("内核未提供系统内存 PSI")?;
        let foreground_psi = foreground
            .as_ref()
            .and_then(|target| read_psi(target.path.join("memory.pressure")))
            .map(PsiWindow::new);
        self.recording = Some(Recording {
            phase,
            policy,
            start: Instant::now(),
            started_at: now,
            system: PsiWindow::new(system),
            foreground,
            foreground_psi,
            high: Some(0),
        });
        self.error.clear();
        if phase == Phase::Baseline {
            self.baseline = None;
        }
        self.enabled = None;
        Ok(())
    }

    pub fn baseline_foreground(&self) -> Option<&Foreground> {
        self.baseline
            .as_ref()
            .and_then(|run| run.foreground.as_ref())
    }

    pub fn recording(&self) -> bool {
        self.recording.is_some()
    }

    pub fn foreground(&self) -> Option<&Foreground> {
        self.recording
            .as_ref()
            .and_then(|run| run.foreground.as_ref())
    }

    pub fn tick(&mut self, system: Option<Psi>) {
        let Some(run) = &mut self.recording else {
            return;
        };
        let Some(system) = system else {
            self.cancel("系统内存 PSI 暂不可用，窗口已取消");
            return;
        };
        run.system.add(system);
        if let Some(target) = &run.foreground {
            if let Some(value) = read_psi(target.path.join("memory.pressure")) {
                if let Some(samples) = &mut run.foreground_psi {
                    samples.add(value);
                }
            } else {
                run.foreground_psi = None;
            }
        }
        let elapsed = run.start.elapsed();
        if elapsed.as_secs() < WINDOW_SECONDS {
            return;
        }
        let run = self.recording.take().unwrap();
        let Some(system) = run.system.result() else {
            self.error = "系统 PSI 累计值重置，窗口已取消".into();
            return;
        };
        let result = ResultWindow {
            policy: run.policy,
            started_at: run.started_at,
            duration_seconds: elapsed.as_secs_f64(),
            system,
            foreground: run.foreground,
            foreground_psi: run.foreground_psi.and_then(PsiWindow::result),
            guard_high: run.high,
        };
        match run.phase {
            Phase::Baseline => self.baseline = Some(result),
            Phase::Enabled => self.enabled = Some(result),
        }
    }

    pub fn state(&self) -> Value {
        let comparison = self.baseline.as_ref().zip(self.enabled.as_ref()).map(
            |(before, after)| {
                json!({
                    "system": reduction(&before.system, &after.system),
                    "foreground": before.foreground_psi.as_ref().zip(after.foreground_psi.as_ref())
                        .map(|(before, after)| reduction(before, after)),
                })
            },
        );
        json!({"active": self.active, "history": self.recent, "experiment": {
            "seconds": WINDOW_SECONDS, "recording": self.recording.as_ref().map(|run| json!({
                "phase": run.phase, "started_at": run.started_at, "foreground": run.foreground,
            })), "baseline": self.baseline, "enabled": self.enabled, "comparison": comparison, "error": self.error,
        }})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_psi_and_memory_events_with_missing_and_reset_values() {
        let psi =
            parse_psi("some avg10=1.20 avg60=0 total=200\nfull avg10=0.10 total=100\n").unwrap();
        assert_eq!(psi.some.avg10, 1.2);
        assert_eq!(psi.full.total_us, 100);
        assert!(parse_psi("some avg10=1 total=10\n").is_none());
        assert!(parse_psi("some avg10=NaN total=10\nfull avg10=0 total=0").is_none());
        let events = Events::parse("low 0\nhigh 4\nmax 3\noom 0\noom_kill 0\n").unwrap();
        let end = Events::parse("oom 1\nhigh 10\nmax 4\n").unwrap();
        assert_eq!(
            end.since(events),
            Some(Events {
                high: 6,
                max: 1,
                oom: 1
            })
        );
        assert_eq!(events.since(end), None);
        assert!(Events::parse("high 1\nmax 0").is_none());
    }

    #[test]
    fn calculates_signed_stall_reduction_from_totals() {
        let mut before =
            PsiWindow::new(parse_psi("some avg10=5 total=20\nfull avg10=2 total=10").unwrap());
        before.add(parse_psi("some avg10=7 total=120\nfull avg10=2 total=30").unwrap());
        let mut after =
            PsiWindow::new(parse_psi("some avg10=2 total=300\nfull avg10=3 total=100").unwrap());
        after.add(parse_psi("some avg10=4 total=330\nfull avg10=5 total=140").unwrap());
        let changes = reduction(&before.result().unwrap(), &after.result().unwrap());
        assert_eq!(changes["some_avg10"], 3.0);
        assert_eq!(changes["some_stall_us"], 70);
        assert_eq!(changes["full_stall_us"], -20);
    }
}
