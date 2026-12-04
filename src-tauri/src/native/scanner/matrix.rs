use serde_json::{json, Map, Value};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::path::{Path, MAIN_SEPARATOR_STR};

const SMALL_FILE_BYTES: u64 = 1024 * 1024;
const SMALL_FILE_LABEL: &str = "小文件（小于1 MB）";
const INVALID_INPUT: &str = "invalid matrix input";

#[derive(Clone, Copy, Default)]
struct Totals {
    bytes: u64,
    count: usize,
    modified_ns: i64,
}

impl Totals {
    fn add(&mut self, other: Self) {
        self.bytes += other.bytes;
        self.count += other.count;
        self.modified_ns = self.modified_ns.max(other.modified_ns);
    }
}

enum Location<'a> {
    Root { name: &'a str, id: String },
    Directory(&'a str),
    File { relative: &'a str, id: &'a str },
    SmallFiles(String),
}

struct Entry<'a> {
    location: Location<'a>,
    totals: Totals,
}

impl Entry<'_> {
    fn is_small_file(&self) -> bool {
        matches!(self.location, Location::File { .. }) && self.totals.bytes < SMALL_FILE_BYTES
    }

    fn sort_key(&self) -> &str {
        match &self.location {
            Location::Root { name, .. } => name,
            Location::Directory(relative) | Location::File { relative, .. } => relative,
            Location::SmallFiles(relative) => relative,
        }
    }
}

fn split(relative: &str) -> (&str, &str) {
    relative.rsplit_once('/').unwrap_or(("", relative))
}

fn ensure_directory<'a>(
    mut relative: &'a str,
    directories: &mut HashMap<&'a str, Totals>,
    children: &mut HashMap<&'a str, Vec<Entry<'a>>>,
) {
    while let std::collections::hash_map::Entry::Vacant(directory) = directories.entry(relative) {
        directory.insert(Totals::default());
        let (parent, _) = split(relative);
        children.entry(relative).or_default();
        children.entry(parent).or_default().push(Entry {
            location: Location::Directory(relative),
            totals: Totals::default(),
        });
        relative = parent;
    }
}

fn summarize(entries: &[Entry<'_>]) -> Totals {
    let mut totals = Totals {
        modified_ns: i64::MIN,
        ..Totals::default()
    };
    for entry in entries {
        totals.add(entry.totals);
    }
    totals
}

fn share(bytes: u64, total: u64) -> Value {
    if total == 0 {
        json!(0)
    } else {
        json!(bytes as f64 / total as f64)
    }
}

fn render_nodes(
    mut entries: Vec<Entry<'_>>,
    parent: &str,
    prefix: &str,
    root: &Path,
    parents: &mut Map<String, Value>,
    casefold: &HashMap<char, &str>,
) -> Value {
    entries.sort_by_cached_key(|entry| {
        let mut key = String::new();
        for ch in entry.sort_key().chars() {
            match casefold.get(&ch) {
                Some(folded) => key.push_str(folded),
                None => key.push(ch.to_ascii_lowercase()),
            }
        }
        (Reverse(entry.totals.bytes), key)
    });
    let total = entries.iter().map(|entry| entry.totals.bytes).sum();
    let displayed = if entries.len() > 200 {
        199
    } else {
        entries.len()
    };
    let mut nodes = Vec::with_capacity(entries.len().min(200));
    for (index, entry) in entries.iter().enumerate() {
        let (id, name, directory, path) = match &entry.location {
            Location::Root { name, id } => (id.clone(), *name, true, None),
            Location::Directory(relative) => (
                format!("{prefix}/{relative}"),
                split(relative).1,
                true,
                Some(relative),
            ),
            Location::SmallFiles(relative) => {
                (format!("{prefix}/{relative}"), SMALL_FILE_LABEL, true, None)
            }
            Location::File { relative, id } => {
                (id.to_string(), split(relative).1, false, Some(relative))
            }
        };
        if directory {
            parents.insert(id.clone(), json!([parent, name]));
        }
        if index < displayed {
            let path = path.map(|relative| root.join(relative.replace('/', MAIN_SEPARATOR_STR)));
            let Totals {
                bytes,
                count,
                modified_ns,
            } = entry.totals;
            nodes.push(json!({
                "id": id, "name": name, "bytes": bytes, "count": count, "directory": directory,
                "modified_ns": (modified_ns != 0).then_some(modified_ns), "share": share(bytes, total),
                "path": path, "relative": if directory { &id } else { "" },
            }));
        }
    }
    if displayed < entries.len() {
        let Totals {
            bytes,
            count,
            modified_ns,
        } = summarize(&entries[displayed..]);
        nodes.push(json!({
            "id": "", "name": "其它", "bytes": bytes, "count": count, "directory": false,
            "modified_ns": (modified_ns != 0).then_some(modified_ns), "share": share(bytes, total),
            "path": null, "relative": "",
        }));
    }
    Value::Array(nodes)
}

pub(super) fn matrix(options: Value) -> Result<Value, String> {
    let roots = options["roots"].as_array().ok_or(INVALID_INPUT)?;
    let mut casefold = HashMap::new();
    for (key, folded) in options["casefold"].as_object().ok_or(INVALID_INPUT)? {
        let mut chars = key.chars();
        let ch = chars.next().ok_or(INVALID_INPUT)?;
        if chars.next().is_some() {
            return Err(INVALID_INPUT.into());
        }
        casefold.insert(ch, folded.as_str().ok_or(INVALID_INPUT)?);
    }

    let mut seen = HashSet::new();
    let mut nodes = Map::new();
    let mut parents = Map::new();
    let mut root_entries = Vec::new();
    for (index, root_data) in roots.iter().enumerate() {
        let root_name = root_data["root"].as_str().ok_or(INVALID_INPUT)?;
        let root = Path::new(root_name);
        let prefix = format!("\0root/{index}");
        let mut directories = HashMap::from([("", Totals::default())]);
        let mut children = HashMap::from([("", Vec::new())]);
        for relative in root_data["directories"].as_array().ok_or(INVALID_INPUT)? {
            ensure_directory(
                relative.as_str().ok_or(INVALID_INPUT)?,
                &mut directories,
                &mut children,
            );
        }
        for file in root_data["files"].as_array().ok_or(INVALID_INPUT)? {
            let [relative, size, modified, id] = file.as_array().ok_or(INVALID_INPUT)?.as_slice()
            else {
                return Err(INVALID_INPUT.into());
            };
            let relative = relative.as_str().ok_or(INVALID_INPUT)?;
            let id = id.as_str().ok_or(INVALID_INPUT)?;
            let totals = Totals {
                bytes: size.as_u64().ok_or(INVALID_INPUT)?,
                count: 1,
                modified_ns: modified.as_i64().ok_or(INVALID_INPUT)?,
            };
            if seen.insert(id) {
                let (parent, _) = split(relative);
                ensure_directory(parent, &mut directories, &mut children);
                directories.get_mut(parent).unwrap().add(totals);
                children.get_mut(parent).unwrap().push(Entry {
                    location: Location::File { relative, id },
                    totals,
                });
            }
        }

        let mut descendants: Vec<_> = directories
            .keys()
            .copied()
            .filter(|path| !path.is_empty())
            .collect();
        descendants.sort_unstable_by_key(|path| Reverse(path.len()));
        for relative in descendants {
            let totals = directories[relative];
            directories.get_mut(split(relative).0).unwrap().add(totals);
        }
        root_entries.push(Entry {
            location: Location::Root {
                name: root_name,
                id: prefix.clone(),
            },
            totals: directories[""],
        });

        for (relative, mut entries) in children {
            let key = if relative.is_empty() {
                prefix.clone()
            } else {
                format!("{prefix}/{relative}")
            };
            for entry in &mut entries {
                if let Location::Directory(relative) = entry.location {
                    entry.totals = directories[relative];
                }
            }
            if entries
                .iter()
                .filter(|entry| entry.is_small_file())
                .take(101)
                .count()
                > 100
            {
                let (small, mut others): (Vec<_>, Vec<_>) =
                    entries.into_iter().partition(Entry::is_small_file);
                let group = format!("\0small/{relative}");
                let group_key = format!("{prefix}/{group}");
                others.push(Entry {
                    location: Location::SmallFiles(group),
                    totals: summarize(&small),
                });
                nodes.insert(
                    group_key.clone(),
                    render_nodes(small, &group_key, &prefix, root, &mut parents, &casefold),
                );
                entries = others;
            }
            let view = render_nodes(entries, &key, &prefix, root, &mut parents, &casefold);
            nodes.insert(key, view);
        }
    }
    nodes.insert(
        String::new(),
        render_nodes(root_entries, "", "", Path::new(""), &mut parents, &casefold),
    );
    Ok(json!({"nodes": nodes, "parents": parents}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matrix_keeps_scope_order_file_identity_and_empty_directories() {
        let data = matrix(json!({
            "roots": [
                {"root": "/z", "directories": ["Empty/leaf", "sub"], "files": [
                    ["sub/ß", 2, -1, "sharp-s"], ["sub/SS", 2, 3, "double-s"],
                    ["sub/az", 1, 2, "az"]
                ]},
                {"root": "/b", "directories": ["sub"], "files": [
                    ["duplicate", 500, 10, "sharp-s"], ["filled", 5, -2, "filled"]
                ]}
            ],
            "casefold": {"ß": "ss"}
        }))
        .unwrap();
        let nodes = &data["nodes"];
        assert_eq!(
            nodes[""][0],
            json!({
                "id": "\0root/1", "name": "/b", "bytes": 5, "count": 1,
                "directory": true, "modified_ns": null, "share": 0.5, "path": null,
                "relative": "\0root/1"
            })
        );
        assert_eq!(nodes[""][1]["modified_ns"], 3);
        assert_eq!(nodes["\0root/0/sub"][0]["id"], "sharp-s");
        assert_eq!(nodes["\0root/0/sub"][0]["modified_ns"], -1);
        assert_eq!(nodes["\0root/0/sub"][1]["id"], "double-s");
        assert_eq!(nodes["\0root/0/Empty/leaf"], json!([]));
        assert_eq!(
            data["parents"]["\0root/0/Empty/leaf"],
            json!(["\0root/0/Empty", "leaf"])
        );
        assert_eq!(nodes["\0root/1"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn matrix_groups_small_files_and_summarizes_all_hidden_entries() {
        let files: Vec<_> = (0..201)
            .map(|index| {
                let name = format!("f{index:03}");
                json!([name, 2, -1 - index, name])
            })
            .collect();
        let data = matrix(json!({
            "roots": [{"root": "/data", "directories": [], "files": files}],
            "casefold": {}
        }))
        .unwrap();
        let group = "\0root/0/\0small/";
        assert_eq!(
            data["parents"][group],
            json!(["\0root/0", "小文件（小于1 MB）"])
        );
        assert_eq!(
            data["nodes"]["\0root/0"][0],
            json!({
                "id": group, "name": "小文件（小于1 MB）", "bytes": 402, "count": 201,
                "directory": true, "modified_ns": -1, "share": 1.0, "path": null,
                "relative": group
            })
        );
        let entries = data["nodes"][group].as_array().unwrap();
        assert_eq!(entries.len(), 200);
        assert_eq!(entries[198]["id"], "f198");
        assert_eq!(
            entries[199],
            json!({
                "id": "", "name": "其它", "bytes": 4, "count": 2, "directory": false,
                "modified_ns": -200, "share": 4.0 / 402.0, "path": null, "relative": ""
            })
        );
    }
}
