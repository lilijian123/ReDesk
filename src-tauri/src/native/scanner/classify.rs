use rayon::prelude::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Deserialize)]
struct Input {
    root: String,
    files: Vec<(String, i128)>,
    // Prefixes include a trailing slash and are ordered deepest first.
    rules: Vec<(String, String, String, bool)>,
    system: Vec<String>,
    cutoff: f64,
    protected_only: bool,
}

fn weight(name: &str, parent: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    match ext {
        "gguf" | "safetensors" | "ckpt" | "pth" | "onnx" => true,
        "bin" | "pt" => {
            if matches!(
                parent.to_lowercase().as_str(),
                "models" | "weights" | "checkpoints"
            ) {
                return true;
            }
            let mut parts = stem.split('-');
            let base = parts.next().unwrap();
            let digits = |s: &str| !s.is_empty() && s.chars().all(char::is_numeric);
            matches!(
                base,
                "model" | "pytorch_model" | "adapter_model" | "weights" | "checkpoint"
            ) && match (parts.next(), parts.next(), parts.next(), parts.next()) {
                (None, None, None, None) => true,
                (Some(a), Some("of"), Some(b), None) => digits(a) && digits(b),
                _ => false,
            }
        }
        _ => false,
    }
}

pub(super) fn classify(options: Value) -> Result<Value, String> {
    let input: Input = serde_json::from_value(options).map_err(|e| e.to_string())?;
    let mut builds = HashSet::new();
    if !input.protected_only {
        for (relative, _) in &input.files {
            let name = relative.rsplit('/').next().unwrap();
            let folder = match name {
                "Cargo.toml" | "pom.xml" => "target",
                "package.json" => ".next",
                _ => continue,
            };
            let parent = &relative[..relative.len() - name.len()];
            builds.insert(format!("{}{parent}{folder}", input.root));
        }
    }
    let classify = |relative: &str, modified: i128| -> Option<&str> {
        let path = format!("{}{relative}", input.root);
        let (dir, name) = path.rsplit_once('/').unwrap();
        for (prefix, key, _, high) in &input.rules {
            if *high && path.starts_with(prefix) {
                return Some(key);
            }
        }
        if input.system.iter().any(|p| {
            path == *p
                || path
                    .strip_prefix(p)
                    .is_some_and(|tail| tail.starts_with('/'))
        }) {
            return Some("system-path");
        }
        let lower = name.to_lowercase().replace('ſ', "s");
        if weight(&lower, dir.rsplit('/').next().unwrap()) {
            return Some("ai-weights");
        }
        if lower.ends_with(".pt") {
            return Some("pt-review");
        }
        if input.protected_only {
            return None;
        }
        for (prefix, key, mode, _) in &input.rules {
            let Some(tail) = path.strip_prefix(prefix) else {
                continue;
            };
            let mut parts = tail.splitn(3, '/');
            let valid = match mode.as_str() {
                "all" => true,
                "old" => modified as f64 / 1e9 <= input.cutoff,
                "chromium" => matches!((parts.next(),parts.next(),parts.next()),
                    (Some(profile),Some("Cache"|"Code Cache"|"GPUCache"),Some(_))
                    if matches!(profile,"Default"|"Guest Profile") || profile.starts_with("Profile ")),
                "firefox" => matches!(
                    (parts.next(), parts.next(), parts.next()),
                    (Some(_), Some("cache2" | "startupCache"), Some(_))
                ),
                _ => false,
            };
            if valid {
                return Some(key);
            }
        }
        if name.ends_with(".pyc") && dir.split('/').any(|p| p == "__pycache__") {
            return Some("pycache");
        }
        if builds.contains(dir)
            || !builds.is_empty()
                && dir
                    .match_indices('/')
                    .any(|(i, _)| builds.contains(&dir[..i]))
        {
            return Some("build");
        }
        None
    };
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(3)
        .build()
        .map_err(|e| e.to_string())?;
    let matches: Vec<_> = pool.install(|| {
        input
            .files
            .par_iter()
            .enumerate()
            .filter_map(|(i, (path, mtime))| classify(path, *mtime).map(|key| (i, key)))
            .collect()
    });
    Ok(json!(matches))
}

#[test]
fn protected_prefixes_respect_boundaries_and_override_deeper_cache_rules() {
    let result = classify(json!({
        "root": "/", "system": ["/usr"], "cutoff": 0, "protected_only": false,
        "rules": [["/data/cache/", "pip", "all", false], ["/data/", "models", "all", true]],
        "files": [["usr/lib/test", 1], ["usr2/lib/test", 1], ["data/cache/file", 1],
                  ["model-01-of-02.bin", 1], ["other.bin", 1], ["a.pt", 1]]
    }))
    .unwrap();
    assert_eq!(
        result,
        json!([
            [0, "system-path"],
            [2, "models"],
            [3, "ai-weights"],
            [5, "pt-review"]
        ])
    );
}
