//! Read-only index for one settled scan. IDs are the original absolute paths;
//! device/inode/ctime never leave the service that authorizes the preview.
use super::super::casefold;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    cmp::Ordering,
    collections::{HashMap, VecDeque},
    fs::File,
    io::{BufRead, BufReader, Read},
    ops::Range,
    path::Path,
};

const MAX_ROWS: usize = 1_200_000;
const MAX_GROUPS: usize = 65_536;
const MAX_BYTES: usize = 128 * 1024 * 1024;
const INVALID: &str = "无效的文件索引快照";
const RISKS: [&str; 3] = ["low", "medium", "high"];

#[derive(Deserialize)]
pub(super) struct Header {
    version: u8,
    pub generation: u64,
    pub job: u64,
    roots: Vec<String>,
    groups: usize,
    count: usize,
    reasons: Vec<String>,
}

#[derive(Deserialize)]
struct Group {
    id: String,
    name: String,
    category: String,
    risk: String,
    reason: String,
    recommended: bool,
    keep_one: bool,
    count: u32,
    #[serde(skip)]
    range: Range<u32>,
    #[serde(skip)]
    keep: Option<[u32; 3]>,
}

// Compact positions into a single UTF-8 arena. A lowercase path is stored
// just once. Sorting moves only u32 IDs, never names or FileRecords.
struct Row {
    bytes: u64,
    modified: i64,
    path: Range<u32>,
    folded: Range<u32>,
    name: u32,
    group: u32,
    root: u16,
    reason: u16,
}

#[derive(Default)]
struct Records {
    text: String,
    rows: Vec<Row>,
    groups: Vec<Group>,
    group_ids: HashMap<String, u32>,
    roots: Vec<String>,
    reasons: Vec<String>,
}

fn span(text: &mut String, value: &str) -> Result<Range<u32>, String> {
    let start = text.len();
    if start + value.len() > MAX_BYTES {
        return Err(INVALID.into());
    }
    text.push_str(value);
    Ok(start as u32..text.len() as u32)
}

impl Records {
    fn row(&self, id: u32) -> &Row {
        &self.rows[id as usize]
    }

    fn group(&self, row: &Row) -> &Group {
        &self.groups[row.group as usize]
    }

    fn path(&self, row: &Row) -> &str {
        &self.text[row.path.start as usize..row.path.end as usize]
    }

    fn folded(&self, row: &Row) -> &str {
        &self.text[row.folded.start as usize..row.folded.end as usize]
    }

    fn name(&self, row: &Row) -> &str {
        &self.text[row.name as usize..row.folded.end as usize]
    }

    fn risk(&self, row: &Row) -> usize {
        if row.reason != 0 {
            return 2;
        }
        match self.group(row).risk.as_str() {
            "low" => 0,
            "medium" => 1,
            _ => 2,
        }
    }

    fn render(&self, id: u32) -> Value {
        let row = self.row(id);
        let group = self.group(row);
        let path = self.path(row);
        let reason = if row.reason == 0 {
            &group.reason
        } else {
            &self.reasons[row.reason as usize - 1]
        };
        json!({"id": path, "path": path, "name": path.rsplit('/').next().unwrap(),
               "bytes":row.bytes, "modified":row.modified, "group":group.id,
               "risk":RISKS[self.risk(row)], "reason":reason, "readonly":row.reason != 0})
    }

    fn compare(&self, left: u32, right: u32, order: Order) -> Ordering {
        let (a, b) = (self.row(left), self.row(right));
        let primary = match order.column {
            Column::Bytes => a.bytes.cmp(&b.bytes),
            Column::Name => self.name(a).cmp(self.name(b)),
            Column::Path => self.folded(a).cmp(self.folded(b)),
            Column::Risk => self.risk(a).cmp(&self.risk(b)),
            Column::Group => self.group(a).name.cmp(&self.group(b).name),
        };
        // Python applies the secondary stable sort to (-size, id), not to
        // arbitrary scanner order. Reversing must not reverse equivalent rows.
        (if order.descending {
            primary.reverse()
        } else {
            primary
        })
        .then_with(|| b.bytes.cmp(&a.bytes))
        .then_with(|| self.path(a).cmp(self.path(b)))
    }

    fn keep(&self, range: Range<u32>) -> [u32; 3] {
        let oldest = range.clone().min_by_key(|&id| {
            let row = self.row(id);
            (row.modified, self.path(row))
        });
        let newest = range.clone().min_by_key(|&id| {
            let row = self.row(id);
            (std::cmp::Reverse(row.modified), self.path(row))
        });
        let shallowest = range.min_by_key(|&id| {
            let path = self.path(self.row(id));
            (Path::new(path).components().count(), path)
        });
        [oldest.unwrap(), newest.unwrap(), shallowest.unwrap()]
    }

    fn read(file: File, header: Header) -> Result<Self, String> {
        if header.version != 1
            || header.groups > MAX_GROUPS
            || header.count > MAX_ROWS
            || header.roots.len() > u16::MAX as usize
            || file.metadata().map_err(|_| INVALID)?.len() > MAX_BYTES as u64
        {
            return Err(INVALID.into());
        }
        let mut data = Self {
            text: String::with_capacity(4096),
            rows: Vec::with_capacity(header.count),
            roots: header.roots,
            reasons: header.reasons,
            ..Self::default()
        };
        let mut input = BufReader::with_capacity(256 * 1024, file);
        let mut buffer = Vec::new();
        let mut path = String::new();
        for group_id in 0..header.groups as u32 {
            buffer.clear();
            input
                .by_ref()
                .take(65536)
                .read_until(b'\n', &mut buffer)
                .map_err(|_| INVALID)?;
            let mut group: Group = serde_json::from_slice(&buffer).map_err(|_| INVALID)?;
            let start = data.rows.len() as u32;
            if group.count == 0
                || group.count as usize > header.count - start as usize
                || !RISKS.contains(&group.risk.as_str())
                || data.group_ids.insert(group.id.clone(), group_id).is_some()
            {
                return Err(INVALID.into());
            }
            group.range = start..start + group.count;
            for _ in 0..group.count {
                // v1 corresponds to native_scanner.write_query_snapshot's <QqHHI.
                let mut raw = [0u8; 24];
                input.read_exact(&mut raw).map_err(|_| INVALID)?;
                let bytes = u64::from_le_bytes(raw[..8].try_into().unwrap());
                let modified = i64::from_le_bytes(raw[8..16].try_into().unwrap());
                let root = u16::from_le_bytes(raw[16..18].try_into().unwrap());
                let reason = u16::from_le_bytes(raw[18..20].try_into().unwrap());
                let len = u32::from_le_bytes(raw[20..].try_into().unwrap()) as usize;
                if len == 0 || len > 65536 || reason as usize > data.reasons.len() {
                    return Err(INVALID.into());
                }
                buffer.resize(len, 0);
                input.read_exact(&mut buffer).map_err(|_| INVALID)?;
                let relative = std::str::from_utf8(&buffer).map_err(|_| INVALID)?;
                let prefix = data.roots.get(root as usize).ok_or(INVALID)?;
                if !prefix.starts_with('/')
                    || relative.contains('\0')
                    || relative
                        .split('/')
                        .any(|part| matches!(part, "" | "." | ".."))
                {
                    return Err(INVALID.into());
                }
                path.clear();
                path.push_str(prefix);
                if !path.ends_with('/') {
                    path.push('/');
                }
                path.push_str(relative);
                let original = span(&mut data.text, &path)?;
                let folded = if path
                    .bytes()
                    .all(|b| b.is_ascii() && !b.is_ascii_uppercase())
                {
                    original.clone()
                } else {
                    let key = casefold(&path);
                    if key == path {
                        original.clone()
                    } else {
                        span(&mut data.text, &key)?
                    }
                };
                let name = data.text[folded.start as usize..folded.end as usize]
                    .rfind('/')
                    .ok_or(INVALID)? as u32
                    + folded.start
                    + 1;
                data.rows.push(Row {
                    bytes,
                    modified,
                    path: original,
                    folded,
                    name,
                    root,
                    reason,
                    group: group_id,
                });
            }
            if group.keep_one {
                group.keep = Some(data.keep(group.range.clone()));
            }
            data.groups.push(group);
        }
        if data.rows.len() != header.count || !input.fill_buf().map_err(|_| INVALID)?.is_empty() {
            return Err(INVALID.into());
        }
        Ok(data)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Column {
    Bytes,
    Name,
    Path,
    Risk,
    Group,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Order {
    column: Column,
    descending: bool,
}
const LARGEST: Order = Order {
    column: Column::Bytes,
    descending: true,
};

#[derive(Clone, PartialEq, Eq)]
struct Filter {
    scope: Option<u16>,
    group: Option<u32>,
    query: String,
    category: String,
    risk: String,
    minimum: u64,
}

struct Page {
    offset: usize,
    limit: usize,
    order: Order,
}

impl Page {
    fn parse(payload: &Value) -> Result<Self, String> {
        let page_error = "无效的分页参数";
        let sort_error = "无效的排序条件";
        let number = |name: &str, default: u64| {
            payload
                .get(name)
                .map_or(Some(default), Value::as_u64)
                .ok_or(page_error)
        };
        let offset = number("offset", 0)? as usize;
        let limit = number("limit", 100)?.min(200) as usize;
        if limit == 0 {
            return Err(page_error.into());
        }
        let column = match payload.get("sort").map_or(Some("bytes"), Value::as_str) {
            Some("bytes") => Column::Bytes,
            Some("name") => Column::Name,
            Some("path") => Column::Path,
            Some("group") => Column::Group,
            Some("risk") => Column::Risk,
            _ => return Err(sort_error.into()),
        };
        let descending = payload
            .get("descending")
            .map_or(Some(true), Value::as_bool)
            .ok_or(sort_error)?;
        Ok(Self {
            offset,
            limit,
            order: Order { column, descending },
        })
    }
}

impl Filter {
    fn parse(data: &Records, payload: &Value) -> Result<Self, String> {
        let field = |key| {
            payload
                .get(key)
                .map_or(Some(""), Value::as_str)
                .ok_or("无效的文件筛选条件")
        };
        let scope = match field("scope")? {
            "" => None,
            path => Some(
                data.roots
                    .iter()
                    .position(|root| root == path)
                    .ok_or("范围必须是本次扫描根目录")? as u16,
            ),
        };
        let minimum = match payload.get("minimum") {
            None => 0,
            Some(value) => match value.as_u64() {
                Some(n) => n,
                None => value
                    .as_f64()
                    .filter(|v| *v >= 0.0)
                    .ok_or("文件大小下限必须非负")?
                    .ceil() as u64,
            },
        };
        let group = match field("group")? {
            "" => None,
            key => Some(*data.group_ids.get(key).ok_or("文件分组已失效，请刷新")?),
        };
        Ok(Self {
            scope,
            group,
            minimum,
            category: field("category")?.to_owned(),
            risk: field("risk")?.to_owned(),
            query: casefold(
                field("query")?.trim_matches(|c: char| {
                    c.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&c)
                }),
            ),
        })
    }
}

#[derive(Default, Clone)]
struct Total {
    bytes: u128,
    count: u32,
    writable: bool,
}

#[derive(Clone)]
struct Selection {
    filter: Filter,
    ids: Vec<u32>,
    totals: Option<Vec<Total>>,
    order: Order,
}

pub(super) struct Index {
    data: Records,
    sizes: Vec<u32>,
    risks: [Vec<u32>; 3],
    categories: HashMap<String, Vec<u32>>,
    recent: VecDeque<Selection>,
}

impl Index {
    pub fn read(file: File, header: Header) -> Result<Self, String> {
        let data = Records::read(file, header)?;
        let mut sizes: Vec<_> = (0..data.rows.len() as u32).collect();
        sizes.sort_unstable_by(|&a, &b| data.compare(a, b, LARGEST));
        let mut risks: [Vec<u32>; 3] = Default::default();
        let mut categories = HashMap::<String, Vec<u32>>::new();
        for &id in &sizes {
            let row = data.row(id);
            risks[data.risk(row)].push(id);
            let category = &data.group(row).category;
            if !category.is_empty() {
                if let Some(ids) = categories.get_mut(category) {
                    ids.push(id);
                } else {
                    categories.insert(category.clone(), vec![id]);
                }
            }
        }
        Ok(Self {
            data,
            sizes,
            risks,
            categories,
            recent: VecDeque::new(),
        })
    }

    fn select(&self, filter: Filter) -> Selection {
        let data = &self.data;
        let matches = |&id: &u32| {
            let row = data.row(id);
            row.bytes >= filter.minimum
                && filter.scope.is_none_or(|scope| scope == row.root)
                && (filter.risk.is_empty() || filter.risk == RISKS[data.risk(row)])
                && (filter.category.is_empty() || filter.category == data.group(row).category)
                && (filter.query.is_empty() || data.folded(row).contains(&filter.query))
        };
        let ids = if let Some(group) = filter.group {
            // Group members (including duplicate groups) are contiguous in the arena.
            let mut ids: Vec<_> = data.groups[group as usize]
                .range
                .clone()
                .filter(matches)
                .collect();
            ids.sort_unstable_by(|&a, &b| data.compare(a, b, LARGEST));
            ids
        } else {
            let mut candidates = self.sizes.as_slice();
            if !filter.risk.is_empty() {
                candidates = RISKS
                    .iter()
                    .position(|&key| key == filter.risk)
                    .map_or(&[], |risk| self.risks[risk].as_slice());
            }
            if !filter.category.is_empty() {
                let category = self
                    .categories
                    .get(&filter.category)
                    .map_or(&[][..], Vec::as_slice);
                if category.len() < candidates.len() {
                    candidates = category;
                }
            }
            let end = candidates.partition_point(|&id| data.row(id).bytes >= filter.minimum);
            let candidates = &candidates[..end];
            if filter.scope.is_none()
                && filter.query.is_empty()
                && (filter.risk.is_empty() || filter.category.is_empty())
            {
                candidates.to_vec()
            } else {
                candidates.iter().copied().filter(matches).collect()
            }
        };
        Selection {
            filter,
            ids,
            totals: None,
            order: LARGEST,
        }
    }

    pub fn query(&mut self, rows: bool, payload: &Value) -> Result<Value, String> {
        let page = rows.then(|| Page::parse(payload)).transpose()?;
        let filter = Filter::parse(&self.data, payload)?;
        // One filtered ID list is shared by file_groups and file_rows. Repeated
        // pagination consumes only the requested slice, including deep offsets.
        let cached = self.recent.iter().position(|view| {
            view.filter == filter && page.as_ref().is_none_or(|page| view.order == page.order)
        });
        let mut selection = if let Some(position) = cached {
            self.recent.remove(position).unwrap()
        } else if let Some(view) = self
            .recent
            .iter()
            .find(|view| view.filter == filter)
            .filter(|_| page.as_ref().is_some_and(|page| page.order != LARGEST))
        {
            // Reuse the filtered result, but keep the previous order for toggling.
            view.clone()
        } else {
            self.select(filter)
        };
        let data = &self.data;
        let result = if let Some(page) = page {
            if selection.order != page.order {
                selection
                    .ids
                    .sort_unstable_by(|&a, &b| data.compare(a, b, page.order));
                selection.order = page.order;
            }
            let start = page.offset.min(selection.ids.len());
            let end = (start + page.limit).min(selection.ids.len());
            let entries = selection.ids[start..end]
                .iter()
                .map(|&id| data.render(id))
                .collect::<Vec<_>>();
            let mut result = json!({"total": selection.ids.len()});
            result["rows"] = Value::Array(entries);
            result
        } else {
            let totals = selection.totals.get_or_insert_with(|| {
                let mut totals = vec![Total::default(); data.groups.len()];
                for &id in &selection.ids {
                    let row = data.row(id);
                    let total = &mut totals[row.group as usize];
                    total.count += 1;
                    total.bytes += u128::from(row.bytes);
                    total.writable |= row.reason == 0;
                }
                totals
            });
            let mut groups = Vec::new();
            for (group, total) in data.groups.iter().zip(totals) {
                if total.count == 0 {
                    continue;
                }
                // Multiple sparse files may sum above u64. Match the existing
                // JSON transport's numeric representation for such totals.
                let bytes = u64::try_from(total.bytes)
                    .map(Value::from)
                    .unwrap_or_else(|_| json!(total.bytes as f64));
                let mut item = json!({"id":group.id, "name":group.name, "category":group.category,
                    "risk":group.risk,"reason":group.reason, "recommended":group.recommended,
                    "count":total.count,"bytes":bytes,"readonly":!total.writable,
                    "keep_one":group.keep_one});
                if let Some([oldest, newest, shallowest]) = group.keep {
                    // Keep hints refer to the entire duplicate group, not only the visible page.
                    item["keep_suggestions"] = json!({
                        "oldest":data.path(data.row(oldest)),
                        "newest":data.path(data.row(newest)),
                        "shallowest":data.path(data.row(shallowest))
                    });
                }
                groups.push(item);
            }
            Value::Array(groups)
        };
        self.recent.push_front(selection);
        self.recent.truncate(3);
        Ok(result)
    }
}
