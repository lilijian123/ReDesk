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

enum Location {
    Root {
        name: String,
        id: String,
    },
    Directory(String),
    File {
        relative: String,
        id: Option<String>,
    },
    SmallFiles(String),
}

struct Entry {
    location: Location,
    totals: Totals,
}

impl Entry {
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
    children: &mut HashMap<&'a str, Vec<Entry>>,
) {
    while let std::collections::hash_map::Entry::Vacant(directory) = directories.entry(relative) {
        directory.insert(Totals::default());
        let (parent, _) = split(relative);
        children.entry(relative).or_default();
        children.entry(parent).or_default().push(Entry {
            location: Location::Directory(relative.to_owned()),
            totals: Totals::default(),
        });
        relative = parent;
    }
}

fn summarize(entries: &[Entry]) -> Totals {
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

struct Level {
    entries: Vec<Entry>,
    prefix: String,
    root: String,
    rendered: Option<Value>,
}

impl Level {
    fn nodes(&mut self) -> &Value {
        self.rendered.get_or_insert_with(|| {
            render_nodes(
                std::mem::take(&mut self.entries),
                &self.prefix,
                Path::new(&self.root),
            )
        })
    }
}

fn render_nodes(mut entries: Vec<Entry>, prefix: &str, root: &Path) -> Value {
    entries.sort_by_cached_key(|entry| {
        (
            Reverse(entry.totals.bytes),
            crate::native::casefold(entry.sort_key()),
        )
    });
    let total = entries.iter().map(|entry| entry.totals.bytes).sum();
    let displayed = if entries.len() > 200 {
        199
    } else {
        entries.len()
    };
    let mut nodes = Vec::with_capacity(entries.len().min(200));
    for entry in entries.iter().take(displayed) {
        let (id, name, directory, path) = match &entry.location {
            Location::Root { name, id } => (id.clone(), name.as_str(), true, None),
            Location::Directory(relative) => (
                format!("{prefix}/{relative}"),
                split(relative).1,
                true,
                Some(relative),
            ),
            Location::SmallFiles(relative) => {
                (format!("{prefix}/{relative}"), SMALL_FILE_LABEL, true, None)
            }
            Location::File { relative, id } => (
                id.clone()
                    .unwrap_or_else(|| root.join(relative).to_string_lossy().into_owned()),
                split(relative).1,
                false,
                Some(relative),
            ),
        };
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

pub(crate) struct Tree {
    levels: HashMap<String, Level>,
    parents: Map<String, Value>,
}

impl Tree {
    pub(crate) fn build(options: Value) -> Result<Self, String> {
        let roots = options["roots"].as_array().ok_or(INVALID_INPUT)?;
        let mut seen = HashSet::new();
        let mut levels = HashMap::new();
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
                let [relative, size, modified, rest @ ..] =
                    file.as_array().ok_or(INVALID_INPUT)?.as_slice()
                else {
                    return Err(INVALID_INPUT.into());
                };
                let relative = relative.as_str().ok_or(INVALID_INPUT)?;
                let id = rest.first().and_then(Value::as_str);
                let totals = Totals {
                    bytes: size.as_u64().ok_or(INVALID_INPUT)?,
                    count: 1,
                    modified_ns: modified.as_i64().ok_or(INVALID_INPUT)?,
                };
                if id.is_none_or(|id| seen.insert(id)) {
                    let (parent, _) = split(relative);
                    ensure_directory(parent, &mut directories, &mut children);
                    directories.get_mut(parent).unwrap().add(totals);
                    children.get_mut(parent).unwrap().push(Entry {
                        location: Location::File {
                            relative: relative.to_owned(),
                            id: id.map(str::to_owned),
                        },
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
                    name: root_name.to_owned(),
                    id: prefix.clone(),
                },
                totals: directories[""],
            });

            parents.insert(prefix.clone(), json!(["", root_name]));
            let level = |entries| Level {
                entries,
                prefix: prefix.clone(),
                root: root.to_string_lossy().into_owned(),
                rendered: None,
            };
            for (relative, mut entries) in children {
                let key = if relative.is_empty() {
                    prefix.clone()
                } else {
                    format!("{prefix}/{relative}")
                };
                for entry in &mut entries {
                    if let Location::Directory(relative) = &entry.location {
                        parents.insert(
                            format!("{prefix}/{relative}"),
                            json!([key, split(relative).1]),
                        );
                        entry.totals = directories[relative.as_str()];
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
                    parents.insert(group_key.clone(), json!([key, SMALL_FILE_LABEL]));
                    levels.insert(group_key, level(small));
                    entries = others;
                }
                levels.insert(key, level(entries));
            }
        }
        levels.insert(
            String::new(),
            Level {
                entries: root_entries,
                root: String::new(),
                prefix: String::new(),
                rendered: None,
            },
        );
        Ok(Self { levels, parents })
    }

    pub(crate) fn page(&mut self, relative: &str) -> Result<Value, String> {
        let level = self
            .levels
            .get_mut(relative)
            .ok_or("矩阵目录已失效，请返回根目录")?;
        let mut breadcrumbs = Vec::new();
        let mut cursor = relative;
        while !cursor.is_empty() {
            let parent = &self.parents[cursor];
            breadcrumbs.push(json!({"relative":cursor,"name":parent[1]}));
            cursor = parent[0].as_str().ok_or(INVALID_INPUT)?;
        }
        breadcrumbs.reverse();
        Ok(json!({"nodes":level.nodes(),"breadcrumbs":breadcrumbs}))
    }
}

pub(super) fn matrix(options: Value) -> Result<Value, String> {
    let tree = Tree::build(options)?;
    let nodes: Map<_, _> = tree
        .levels
        .into_iter()
        .map(|(key, level)| {
            (
                key,
                render_nodes(level.entries, &level.prefix, Path::new(&level.root)),
            )
        })
        .collect();
    Ok(json!({"nodes":nodes,"parents":tree.parents}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_renders_only_the_requested_level() {
        let mut tree = Tree::build(json!({"roots":[{"root":"/data","directories":["a","b"],
            "files":[["a/f",10,1],["b/g",20,2]]}]}))
        .unwrap();
        let page = tree.page("\0root/0/a").unwrap();
        assert_eq!(page["nodes"][0]["id"], "/data/a/f");
        assert_eq!(page["breadcrumbs"][1]["name"], "a");
        assert_eq!(
            tree.levels
                .values()
                .filter(|level| level.rendered.is_some())
                .count(),
            1
        );
        assert!(tree.page("missing").is_err());
    }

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
