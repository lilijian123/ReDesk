//! Filtering, ordering and paging operate on one immutable native publication.
use super::history::{History, Key, Reading};
use super::process_tree::Tree;
use crate::native::casefold;
use serde_json::{json, Value};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

#[derive(Clone, Copy)]
enum Sort {
    Rss,
    Delta,
    Seconds,
    Pid,
    Name,
}

struct Order {
    indices: Vec<usize>,
    tree: OnceLock<Tree>,
}

pub(super) struct Snapshot {
    meta: Value,
    rows: Vec<Reading>,
    by_pid: HashMap<i32, usize>,
    orders: [OnceLock<Order>; 5],
}

fn identity(value: &Value) -> Result<Key, String> {
    let parse = || {
        let [pid, created] = value.as_array()?.as_slice() else {
            return None;
        };
        let pid = i32::try_from(pid.as_u64()?).ok()?;
        let created = created.as_f64()?;
        (pid > 0 && created.is_finite() && created > 0.).then_some((pid, created))
    };
    parse().ok_or_else(|| "无效的进程身份".into())
}

fn folded(row: &Reading) -> &str {
    row.folded.get_or_init(|| casefold(&row.sample.name))
}

impl Snapshot {
    pub fn new(meta: Value, rows: Vec<Reading>, by_pid: HashMap<i32, usize>) -> Self {
        Self {
            meta,
            rows,
            by_pid,
            orders: Default::default(),
        }
    }

    fn order(&self, sort: Sort) -> &Order {
        self.orders[sort as usize].get_or_init(|| {
            let rows = &self.rows;
            // Python's delta/seconds sorts were stable on top of RSS order.
            let mut indices = match sort {
                Sort::Delta | Sort::Seconds => self.order(Sort::Rss).indices.clone(),
                _ => (0..rows.len()).collect(),
            };
            match sort {
                Sort::Rss => indices.sort_by_key(|&i| Reverse(rows[i].sample.rss)),
                Sort::Delta => indices.sort_by_key(|&i| Reverse(rows[i].delta)),
                Sort::Seconds => {
                    indices.sort_by(|&a, &b| rows[b].seconds.total_cmp(&rows[a].seconds))
                }
                Sort::Pid => indices.sort_unstable_by_key(|&i| rows[i].sample.pid),
                Sort::Name => indices.sort_unstable_by(|&a, &b| {
                    folded(&rows[a])
                        .cmp(folded(&rows[b]))
                        .then_with(|| rows[a].sample.pid.cmp(&rows[b].sample.pid))
                }),
            }
            Order {
                indices,
                tree: OnceLock::new(),
            }
        })
    }

    fn find(&self, key: Key) -> Option<usize> {
        self.by_pid
            .get(&key.0)
            .copied()
            .filter(|&i| self.rows[i].sample.key() == key)
    }

    fn row_json(&self, index: usize, ancestors: &[Key], has_children: bool) -> Value {
        let row = &self.rows[index];
        let sample = &row.sample;
        json!({
            "id": format!("{}:{:?}", sample.pid, sample.created),
            "key": sample.key(), "name": sample.name, "rss": sample.rss, "delta": row.delta,
            "seconds": row.seconds, "depth": ancestors.len(), "ancestor_keys": ancestors,
            "has_children": has_children, "parent_key": row.parent.map(|i| self.rows[i].sample.key())
        })
    }

    pub fn query(&self, payload: &Value) -> Result<Value, String> {
        let args = payload.as_object().ok_or("无效的进程查询")?;
        if args.keys().any(|k| {
            !matches!(
                k.as_str(),
                "offset"
                    | "limit"
                    | "query"
                    | "sort"
                    | "tree"
                    | "expand_tree"
                    | "tree_exceptions"
                    | "key"
            )
        }) {
            return Err("无效的进程查询参数".into());
        }
        let page = |key, default| -> Result<usize, &str> {
            args.get(key)
                .map_or(Some(default), Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .ok_or("无效的分页参数")
        };
        let offset = page("offset", 0)?;
        let limit = page("limit", 100)?.min(200);
        if limit == 0 {
            return Err("无效的分页参数".into());
        }
        let flag = |key, default| {
            args.get(key)
                .map_or(Some(default), Value::as_bool)
                .ok_or("无效的进程树开关")
        };
        let tree = flag("tree", false)?;
        let expanded = flag("expand_tree", true)?;
        let mut exceptions = HashSet::new();
        if !payload["tree_exceptions"].is_null() {
            for value in payload["tree_exceptions"]
                .as_array()
                .ok_or("无效的进程树展开状态")?
            {
                let (pid, created) = identity(value)?;
                exceptions.insert((pid, created.to_bits()));
            }
        }
        let sort = match args.get("sort").map_or(Some("rss"), Value::as_str) {
            Some("rss") => Sort::Rss,
            Some("delta") => Sort::Delta,
            Some("seconds") => Sort::Seconds,
            Some("pid") => Sort::Pid,
            Some("name") => Sort::Name,
            _ => return Err("无效的进程排序方式".into()),
        };
        if !payload["key"].is_null() {
            let index = self.find(identity(&payload["key"])?);
            let rows: Vec<_> = index
                .filter(|_| offset == 0)
                .map(|i| self.row_json(i, &[], false))
                .into_iter()
                .collect();
            let mut page = json!({"total":usize::from(index.is_some())});
            page["rows"] = Value::Array(rows);
            return Ok(page);
        }
        let query = casefold(
            args.get("query")
                .map_or(Some(""), Value::as_str)
                .ok_or("无效的进程搜索")?
                .trim(),
        );
        let all = self.order(sort);
        let filtered;
        let order = if query.is_empty() {
            all
        } else {
            let numeric = query.bytes().all(|b| b.is_ascii_digit());
            let indices = all
                .indices
                .iter()
                .copied()
                .filter(|&i| {
                    let row = &self.rows[i];
                    folded(row).contains(&query)
                        || (numeric && row.sample.pid.to_string().contains(&query))
                })
                .collect();
            filtered = Order {
                indices,
                tree: OnceLock::new(),
            };
            &filtered
        };
        let mut rows = Vec::with_capacity(limit);
        let total = if tree {
            let hierarchy = order
                .tree
                .get_or_init(|| Tree::new(&self.rows, &order.indices));
            let mut total = 0;
            hierarchy.visit(
                &self.rows,
                &order.indices,
                expanded,
                &exceptions,
                |i, ancestors, has_children| {
                    if total >= offset && rows.len() < limit {
                        rows.push(self.row_json(i, ancestors, has_children));
                    }
                    total += 1;
                },
            );
            total
        } else {
            for &i in order.indices.iter().skip(offset).take(limit) {
                rows.push(self.row_json(i, &[], false));
            }
            order.indices.len()
        };
        let mut page = json!({"total":total});
        page["rows"] = Value::Array(rows);
        Ok(page)
    }

    // Only explicit lookups and the selected process need their history in Python.
    pub fn lookup(&self, key: &Value, history: &History) -> Result<Value, String> {
        let key = identity(key)?;
        let Some(i) = self.find(key) else {
            return Ok(Value::Null);
        };
        let mut row = self.row_json(i, &[], false);
        row["points"] = json!(history.points(key));
        Ok(row)
    }

    pub fn active(&self, payload: &Value) -> Result<Value, String> {
        let keys = payload["keys"]
            .as_array()
            .filter(|keys| keys.len() <= 32)
            .ok_or("每次最多请求32个可见进程图标")?;
        let mut active = Vec::new();
        for item in keys {
            let index = self.find(identity(item)?).ok_or("进程已退出或身份已变化")?;
            active.push(self.rows[index].sample.key());
        }
        Ok(json!(active))
    }

    pub fn summary(&self, request: &Value, history: &History) -> Result<Value, String> {
        let mut data = self.meta.clone();
        if request["compact"] != true {
            // Compatibility for older standalone monitor clients.
            data["samples"] = json!(self.rows.iter().map(|row| &row.sample).collect::<Vec<_>>());
            return Ok(data);
        }
        data["process_count"] = json!(self.rows.len());
        if !request["key"].is_null() {
            data["selected"] = self.lookup(&request["key"], history)?;
        }
        if request["controls"] == true {
            data["controls"] = Value::Array(
                self.order(Sort::Rss)
                    .indices
                    .iter()
                    .map(|&i| {
                        let sample = &self.rows[i].sample;
                        json!({"key":sample.key(), "name":sample.name, "rss":sample.rss})
                    })
                    .collect(),
            );
        }
        Ok(data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::sys_monitor::history::Sample;

    fn reading(pid: i32, parent_pid: i32, created: f64, name: &str, rss: Option<u64>) -> Sample {
        Sample {
            pid,
            parent_pid,
            created,
            name: name.to_owned(),
            rss,
        }
    }

    fn fixture() -> Snapshot {
        let mut history = History::default();
        history.update(
            json!({"sample_at":1.}),
            vec![
                reading(1, 0, 1., "init", Some(15)),
                reading(2, 1, 2., "Parent", Some(10)),
                reading(3, 2, 3., "child", Some(90)),
                reading(4, 1, 4., "child", Some(50)),
            ],
        );
        history.update(
            json!({"sample_at":3.}),
            vec![
                reading(1, 0, 1., "init", Some(10)),
                reading(2, 1, 2., "Parent", Some(30)),
                reading(3, 2, 3., "Child", Some(60)),
                reading(4, 1, 4., "child", Some(70)),
                reading(5, 1, 5., "Straße", None),
                reading(6, 99, 6., "进程", Some(900)),
            ],
        )
    }

    fn pids(page: &Value) -> Vec<i64> {
        page["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["key"][0].as_i64().unwrap())
            .collect()
    }

    #[test]
    fn sort_filter_exact_identity_and_stable_tie_breaks() {
        let snapshot = fixture();
        for (sort, expected) in [
            ("rss", [6, 4, 3, 2, 1, 5]),
            ("pid", [1, 2, 3, 4, 5, 6]),
            ("name", [3, 4, 1, 2, 5, 6]),
            ("seconds", [4, 3, 2, 1, 6, 5]),
            ("delta", [4, 2, 6, 1, 3, 5]),
        ] {
            assert_eq!(
                pids(&snapshot.query(&json!({"sort":sort})).unwrap()),
                expected,
                "{sort}"
            );
        }
        let search = |query| {
            snapshot
                .query(&json!({"query":query, "tree":true}))
                .unwrap()
        };
        assert_eq!(pids(&search("  STRASSE  ")), [5]);
        assert_eq!(pids(&search("进程")), [6]);
        assert_eq!(pids(&search("2")), [2]);
        assert_eq!(pids(&search("Child")), [4, 3]);
        assert_eq!(search("Child")["rows"][0]["depth"], 0);
        assert_eq!(search("Child")["rows"][0]["parent_key"], json!([1, 1.]));
        assert_eq!(
            snapshot
                .query(&json!({"key":[2,2.],"query":"nonmatch"}))
                .unwrap()["rows"][0]["id"],
            "2:2.0"
        );
        assert_eq!(
            snapshot.query(&json!({"key":[2,2.01]})).unwrap()["total"],
            0
        );
    }

    #[test]
    fn pagination_skips_hidden_branches_and_preserves_ancestors() {
        let snapshot = fixture();
        let page = snapshot
            .query(&json!({"tree":true,"offset":4,"limit":1}))
            .unwrap();
        assert_eq!(pids(&page), [3]);
        assert_eq!(page["rows"][0]["ancestor_keys"], json!([[1, 1.], [2, 2.]]));
        assert_eq!(page["rows"][0]["depth"], 2);
        let collapsed = snapshot
            .query(&json!({"tree":true, "tree_exceptions":[[2,2.]]}))
            .unwrap();
        assert_eq!(pids(&collapsed), [6, 1, 4, 2, 5]);
        assert_eq!(collapsed["total"], 5);
        assert_eq!(collapsed["rows"][3]["has_children"], true);
        let opened = snapshot
            .query(&json!({"tree":true,"expand_tree":false,"tree_exceptions":[[1,1.],[2,99.]]}))
            .unwrap();
        assert_eq!(opened, collapsed);
        assert_eq!(
            pids(
                &snapshot
                    .query(&json!({"tree":true,"expand_tree":false}))
                    .unwrap()
            ),
            [6, 1]
        );
        assert_eq!(
            snapshot.query(&json!({"offset":u64::MAX})).unwrap()["rows"],
            json!([])
        );
    }

    #[test]
    fn newer_parents_self_links_cycles_and_deep_trees_are_safe() {
        let mut history = History::default();
        let cyclic = history.update(
            json!({"sample_at":0.}),
            vec![
                reading(1, 2, 1., "earlier", None),
                reading(2, 2, 2., "self", None),
                reading(3, 4, 3., "a", Some(0)),
                reading(4, 3, 3., "b", Some(0)),
            ],
        );
        let page = cyclic.query(&json!({"tree":true})).unwrap();
        assert_eq!(pids(&page), [1, 2, 3, 4]);
        assert_eq!(page["rows"][0]["parent_key"], Value::Null);
        assert_eq!(page["rows"][1]["parent_key"], Value::Null);
        let deep = history.update(
            json!({"sample_at":1.}),
            (1..=5_000)
                .map(|pid| reading(pid, pid - 1, pid as f64, "node", Some(0)))
                .collect(),
        );
        let tail = deep.query(&json!({"tree":true, "offset":4_999})).unwrap();
        assert_eq!(tail["rows"][0]["depth"], 4_999);
        let flat = deep.query(&json!({"limit":10_000})).unwrap();
        assert_eq!(flat["rows"].as_array().unwrap().len(), 200);
        assert_eq!(flat["total"], 5_000);
    }

    #[test]
    fn invalid_requests_are_not_coerced() {
        for request in [
            json!({"tree":1}),
            json!({"expand_tree":"no"}),
            json!({"tree_exceptions":{}}),
            json!({"tree_exceptions":[[0,1.]]}),
            json!({"offset":-1}),
            json!({"limit":true}),
            json!({"limit":0}),
            json!({"sort":"cpu"}),
            json!({"key":[1]}),
            json!({"key":[1,0]}),
            json!({"key":[1,2,3]}),
            json!({"key":[1.1,2.]}),
            json!({"controls":true}),
        ] {
            assert!(fixture().query(&request).is_err(), "{request}");
        }
    }
}
