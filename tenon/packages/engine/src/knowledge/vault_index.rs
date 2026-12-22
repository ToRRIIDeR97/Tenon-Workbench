use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use super::vault_pages;
use super::wiki_links::{backlinks, lowercase, snippet, space};
use crate::collate::{key, Key};
use crate::frontmatter;
use crate::planner::store::canonical;

const MAX_BYTES: u64 = 5 * 1024 * 1024;
const PATH_LIMIT: usize = 400;
const SEGMENT_LIMIT: usize = 120;
const PAGE_LIMIT: usize = 1_000;
const HEADING_LIMIT: usize = 1_000;
const RADIUS: i64 = 60;
const RECENT: i64 = 2_000;
const BOM: u16 = 0xFEFF;
const SLASH: u16 = b'/' as u16;
const BACKSLASH: u16 = b'\\' as u16;
const DOT: u16 = b'.' as u16;
const SPACE: u16 = b' ' as u16;
const TAB: u16 = b'\t' as u16;
const HASH: u16 = b'#' as u16;
const DASH: u16 = b'-' as u16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Skip {
    NotFound,
    Invalid,
    Platform,
}

impl Skip {
    pub fn tag(self) -> &'static str {
        match self {
            Skip::NotFound => "KnowledgeVault.NotFoundError",
            Skip::Invalid => "KnowledgeVault.InvalidError",
            Skip::Platform => "PlatformError",
        }
    }
}

pub struct Fresh {
    pub stamp: u32,
    pub info: String,
}

pub struct Refresh {
    pub changed: bool,
    pub live: Vec<u32>,
    pub fresh: Vec<Fresh>,
    pub skipped: Vec<(Vec<u16>, Skip)>,
}

pub struct Hit {
    pub stamp: u32,
    pub snippet: Vec<u16>,
}

struct Page {
    stamp: u32,
    canonical: PathBuf,
    modified: i64,
    loaded: i64,
    size: u64,
    path: Vec<u16>,
    path_lower: Vec<u16>,
    body: Vec<u16>,
    lower: Text,
    links: Vec<(Vec<u16>, Vec<u16>)>,
    owner: Option<Vec<u16>>,
    title: Vec<u16>,
    title_lower: Vec<u16>,
    title_key: Key,
    path_key: Key,
    updated_key: Key,
}

pub struct Index {
    directory: PathBuf,
    pages: Vec<Page>,
    stamps: HashMap<u32, usize>,
    order: Vec<u32>,
    ordered: Vec<usize>,
    backlinks: HashMap<Vec<u16>, Vec<(u32, usize)>>,
    next: u32,
}

impl Index {
    pub fn new(directory: &str) -> Index {
        let directory = PathBuf::from(directory);
        Index {
            directory: canonical(&directory).unwrap_or(directory),
            pages: Vec::new(),
            stamps: HashMap::new(),
            order: Vec::new(),
            ordered: Vec::new(),
            backlinks: HashMap::new(),
            next: 0,
        }
    }

    pub fn folders(&self) -> Vec<Vec<u16>> {
        let Ok(entries) = fs::read_dir(&self.directory) else {
            return Vec::new();
        };
        entries
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .map(|entry| name_units(&entry.file_name()))
            .filter(|name| name.first() != Some(&DOT))
            .collect()
    }

    pub fn refresh(&mut self, owners: &[(Vec<u16>, Vec<u16>)]) -> Refresh {
        let owners: HashMap<&[u16], &[u16]> = owners
            .iter()
            .map(|(folder, id)| (folder.as_slice(), id.as_slice()))
            .collect();
        let mut found = Vec::new();
        let nocase = cfg!(any(windows, target_os = "macos"));
        walk(&self.directory, &mut Vec::new(), &mut found, &|name| {
            markdown_name(name, nocase)
        });
        let mut previous: HashMap<Vec<u16>, Page> = std::mem::take(&mut self.pages)
            .into_iter()
            .map(|page| (page.path.clone(), page))
            .collect();
        let mut fresh = Vec::new();
        let mut skipped = Vec::new();
        let mut parents = HashMap::new();
        for path in found {
            let owner = owner_of(&path, &owners);
            if !listed(&path, owner.is_some()) {
                continue;
            }
            let cached = previous.remove(&path);
            match self.load(path.clone(), cached, &mut parents) {
                Ok((mut page, info)) => {
                    page.owner = owner.map(<[u16]>::to_vec);
                    if let Some(info) = info {
                        fresh.push(Fresh {
                            stamp: page.stamp,
                            info,
                        });
                    }
                    self.pages.push(page);
                }
                Err(skip) => skipped.push((path, skip)),
            }
        }
        let changed = !fresh.is_empty() || !previous.is_empty();
        self.stamps = self
            .pages
            .iter()
            .enumerate()
            .map(|(at, page)| (page.stamp, at))
            .collect();
        if changed {
            self.sort();
        }
        self.resolve_order();
        Refresh {
            changed,
            live: self.pages.iter().map(|page| page.stamp).collect(),
            fresh,
            skipped,
        }
    }

    fn load(
        &mut self,
        path: Vec<u16>,
        cached: Option<Page>,
        parents: &mut HashMap<Vec<u16>, Option<PathBuf>>,
    ) -> Result<(Page, Option<String>), Skip> {
        let absolute = self.absolute(&path);
        let own = fs::symlink_metadata(&absolute).map_err(io_skip)?;
        let split = path.iter().rposition(|unit| *unit == SLASH);
        let plain = own.is_file().then(|| {
            let folder = &path[..split.unwrap_or(0)];
            if !parents.contains_key(folder) {
                let real = absolute.parent().and_then(|parent| canonical(parent).ok());
                parents.insert(folder.to_vec(), real);
            }
            parents.get(folder).cloned().flatten()
        });
        let real = match (plain.flatten(), absolute.file_name()) {
            (Some(parent), Some(name)) => parent.join(name),
            _ => canonical(&absolute).map_err(|_| Skip::Invalid)?,
        };
        if !inside(&self.directory, &real) {
            return Err(Skip::Invalid);
        }
        let meta = if own.is_file() {
            own
        } else {
            fs::metadata(&real).map_err(io_skip)?
        };
        if !meta.is_file() {
            return Err(Skip::Invalid);
        }
        if meta.len() > MAX_BYTES {
            return Err(Skip::Invalid);
        }
        let modified = meta
            .modified()
            .map(milliseconds)
            .map_err(|_| Skip::Platform)?;
        if let Some(page) = cached.filter(|page| {
            modified > 0
                && page.canonical == real
                && page.modified == modified
                && page.size == meta.len()
        }) {
            return Ok((page, None));
        }
        let loaded = milliseconds(SystemTime::now());
        let bytes = fs::read(&real).map_err(io_skip)?;
        let units: Vec<u16> = String::from_utf8_lossy(&bytes).encode_utf16().collect();
        let source = units.strip_prefix(&[BOM]).unwrap_or(&units);
        let parsed = frontmatter::load(source).map_err(|_| Skip::Invalid)?;
        let body = source[parsed.content..].to_vec();
        let relative = String::from_utf16_lossy(&path);
        let entries = vault_pages::entries_of(&parsed.data, &parsed.graph);
        let info = vault_pages::describe(&relative, &entries, &parsed.graph, &body, None)
            .map_err(|_| Skip::Invalid)?;
        let mut json = String::new();
        vault_pages::write_info(&mut json, &info, &parsed.graph, false)
            .map_err(|_| Skip::Invalid)?;
        let stamp = self.next;
        self.next = self.next.wrapping_add(1);
        let path_key = key(&path);
        let page = Page {
            stamp,
            canonical: real,
            modified,
            loaded,
            size: meta.len(),
            path_lower: lowercase(&path),
            lower: Text::new(lowercase(&body)),
            links: backlinks(&body, RADIUS),
            body,
            path,
            owner: None,
            title: info.title.clone(),
            title_lower: lowercase(&info.title),
            title_key: key(&info.title),
            path_key,
            updated_key: key(&info.updated_at.encode_utf16().collect::<Vec<u16>>()),
        };
        Ok((page, Some(json)))
    }

    fn absolute(&self, path: &[u16]) -> PathBuf {
        path.split(|unit| *unit == SLASH)
            .fold(self.directory.clone(), |out, segment| {
                out.join(os_name(segment))
            })
    }

    fn sort(&mut self) {
        let mut order: Vec<&Page> = self.pages.iter().collect();
        order.sort_by(|left, right| {
            right
                .updated_key
                .cmp(&left.updated_key)
                .then_with(|| left.path_key.cmp(&right.path_key))
                .then_with(|| left.path.cmp(&right.path))
        });
        self.order = order.into_iter().map(|page| page.stamp).collect();
        self.resolve_order();
        let mut backlinks: HashMap<Vec<u16>, Vec<(u32, usize)>> = HashMap::new();
        for page in self.ordered() {
            for (at, (key, _)) in page.links.iter().enumerate() {
                backlinks
                    .entry(key.clone())
                    .or_default()
                    .push((page.stamp, at));
            }
        }
        self.backlinks = backlinks;
    }

    fn resolve_order(&mut self) {
        self.ordered = self
            .order
            .iter()
            .filter_map(|stamp| self.stamps.get(stamp).copied())
            .collect();
    }

    fn page(&self, stamp: u32) -> Option<&Page> {
        self.stamps.get(&stamp).map(|at| &self.pages[*at])
    }

    fn ordered(&self) -> impl Iterator<Item = &Page> {
        self.ordered.iter().map(|at| &self.pages[*at])
    }

    pub fn forget(&mut self, path: &[u16]) {
        if let Some(page) = self.pages.iter_mut().find(|page| page.path == path) {
            page.size = u64::MAX;
        }
    }

    pub fn forget_recent(&mut self) {
        for page in &mut self.pages {
            if page.loaded.saturating_sub(page.modified) < RECENT {
                page.size = u64::MAX;
            }
        }
    }

    pub fn identity(&self, stamp: u32) -> Option<(&[u16], &[u16])> {
        self.page(stamp)
            .map(|page| (page.path.as_slice(), page.title.as_slice()))
    }

    pub fn list(&self, project: Option<&[u16]>, query: &[u16]) -> Vec<u32> {
        let needle = Needle::new(query);
        let mut out = Vec::new();
        for page in self.ordered() {
            if project.is_some_and(|id| page.owner.as_deref() != Some(id)) {
                continue;
            }
            if !query.is_empty()
                && !contains(&page.title_lower, query)
                && !contains(&page.path_lower, query)
                && !page.lower.contains(&needle)
            {
                continue;
            }
            out.push(page.stamp);
            if out.len() >= PAGE_LIMIT {
                break;
            }
        }
        out
    }

    pub fn search(&self, needle: &[u16], limit: usize) -> Vec<Hit> {
        if needle.is_empty() {
            return Vec::new();
        }
        let wanted = Needle::new(needle);
        let mut titles = Vec::new();
        let mut bodies = Vec::new();
        for page in self.ordered() {
            let in_title = find(&page.title_lower, needle);
            let in_body = page.lower.find(&wanted);
            if in_title.is_none() && in_body.is_none() {
                continue;
            }
            let hit = || Hit {
                stamp: page.stamp,
                snippet: match in_body {
                    None => snippet(&page.body, 0, 0, 80),
                    Some(at) => snippet(
                        &page.body,
                        page.lower.units_before(at) as i64,
                        needle.len() as i64,
                        RADIUS,
                    ),
                },
            };
            if in_title.is_some() {
                titles.push(hit());
                if titles.len() >= limit {
                    break;
                }
            } else if bodies.len() < limit {
                bodies.push(hit());
            }
        }
        titles.extend(bodies);
        titles.truncate(limit);
        titles
    }

    pub fn linking(&self, keys: &[Vec<u16>], exclude: &[u16]) -> Vec<Hit> {
        let mut seen: HashSet<&[u16]> = HashSet::new();
        let mut hits = Vec::new();
        for key in keys {
            let Some(list) = self.backlinks.get(key) else {
                continue;
            };
            for (stamp, at) in list {
                let Some(page) = self.page(*stamp) else {
                    continue;
                };
                if page.path == exclude || seen.contains(page.path.as_slice()) {
                    continue;
                }
                seen.insert(&page.path);
                hits.push((
                    page,
                    Hit {
                        stamp: *stamp,
                        snippet: page.links[*at].1.clone(),
                    },
                ));
            }
        }
        hits.sort_by(|(left, _), (right, _)| {
            left.title_key
                .cmp(&right.title_key)
                .then_with(|| left.path_key.cmp(&right.path_key))
        });
        hits.into_iter()
            .take(PAGE_LIMIT)
            .map(|(_, hit)| hit)
            .collect()
    }
}

fn milliseconds(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(after) => after.as_millis() as i64,
        Err(before) => -(before.duration().as_millis() as i64),
    }
}

fn io_skip(error: std::io::Error) -> Skip {
    if error.kind() == ErrorKind::NotFound {
        Skip::NotFound
    } else {
        Skip::Platform
    }
}

pub(crate) fn inside(base: &Path, child: &Path) -> bool {
    let mut child = child.components();
    base.components().all(|part| {
        child
            .next()
            .is_some_and(|other| same_component(part.as_os_str(), other.as_os_str()))
    })
}

fn same_component(left: &std::ffi::OsStr, right: &std::ffi::OsStr) -> bool {
    if cfg!(windows) {
        left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase()
    } else {
        left == right
    }
}

#[cfg(windows)]
fn name_units(name: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    name.encode_wide().collect()
}

#[cfg(not(windows))]
fn name_units(name: &std::ffi::OsStr) -> Vec<u16> {
    name.to_string_lossy().encode_utf16().collect()
}

#[cfg(windows)]
fn os_name(units: &[u16]) -> std::ffi::OsString {
    use std::os::windows::ffi::OsStringExt;
    std::ffi::OsString::from_wide(units)
}

#[cfg(not(windows))]
fn os_name(units: &[u16]) -> std::ffi::OsString {
    String::from_utf16_lossy(units).into()
}

fn walk(
    directory: &Path,
    prefix: &mut Vec<u16>,
    out: &mut Vec<Vec<u16>>,
    wanted: &dyn Fn(&[u16]) -> bool,
) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let raw = entry.file_name();
        let name = name_units(&raw);
        if name.first() == Some(&DOT) {
            continue;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let start = prefix.len();
        prefix.extend(
            name.iter()
                .map(|unit| if *unit == BACKSLASH { SLASH } else { *unit }),
        );
        if kind.is_dir() {
            if os_name(&name) == raw {
                prefix.push(SLASH);
                walk(&entry.path(), prefix, out, wanted);
            }
        } else if wanted(&name) {
            out.push(prefix.clone());
        }
        prefix.truncate(start);
    }
}

fn markdown_name(name: &[u16], nocase: bool) -> bool {
    let Some(tail) = name.len().checked_sub(3).map(|at| &name[at..]) else {
        return false;
    };
    let wanted = [DOT, b'm' as u16, b'd' as u16];
    if nocase {
        tail.iter()
            .zip(wanted)
            .all(|(unit, want)| ascii_lower(*unit) == want)
    } else {
        tail == wanted
    }
}

fn ascii_lower(unit: u16) -> u16 {
    if (b'A' as u16..=b'Z' as u16).contains(&unit) {
        unit + 32
    } else {
        unit
    }
}

fn owner_of<'a>(path: &[u16], owners: &HashMap<&[u16], &'a [u16]>) -> Option<&'a [u16]> {
    let slash = path.iter().position(|unit| *unit == SLASH)?;
    owners.get(&path[..slash]).copied()
}

fn listed(path: &[u16], owned: bool) -> bool {
    if !is_page_path(path) {
        return false;
    }
    let segments: Vec<&[u16]> = path.split(|unit| *unit == SLASH).collect();
    if segments.len() > 2 && owned && ascii_equal(segments[1], b"log") {
        return false;
    }
    let name = segments.last().copied().unwrap_or_default();
    !is_conflict_copy(name)
}

fn ascii_equal(units: &[u16], word: &[u8]) -> bool {
    units.len() == word.len()
        && units
            .iter()
            .zip(word)
            .all(|(unit, byte)| ascii_lower(*unit) == *byte as u16)
}

fn contains_ascii(units: &[u16], word: &[u8]) -> bool {
    units
        .windows(word.len())
        .any(|window| ascii_equal(window, word))
}

pub fn is_page_path(value: &[u16]) -> bool {
    if value.is_empty() || value.len() > PATH_LIMIT || !markdown_name(value, true) {
        return false;
    }
    if value.contains(&BACKSLASH)
        || value.first() == Some(&SLASH)
        || value
            .iter()
            .any(|unit| *unit < 0x20 || b"<>:\"|?*".iter().any(|byte| *unit == *byte as u16))
    {
        return false;
    }
    value.split(|unit| *unit == SLASH).all(|segment| {
        !segment.is_empty()
            && char::decode_utf16(segment.iter().copied()).count() <= SEGMENT_LIMIT
            && segment.first() != Some(&DOT)
            && !matches!(segment.last(), Some(&DOT) | Some(&SPACE))
            && !segment.first().is_some_and(|unit| space(*unit))
            && !segment.last().is_some_and(|unit| space(*unit))
            && !reserved_device(segment)
    })
}

fn reserved_device(segment: &[u16]) -> bool {
    let stem = |length: usize| match segment.get(length) {
        None => true,
        Some(unit) => *unit == DOT,
    };
    let digit = |at: usize| {
        segment
            .get(at)
            .is_some_and(|unit| (b'0' as u16..=b'9' as u16).contains(unit))
    };
    let head = |word: &[u8]| segment.len() >= 3 && ascii_equal(&segment[..3], word);
    ((head(b"con") || head(b"prn") || head(b"aux") || head(b"nul")) && stem(3))
        || ((head(b"com") || head(b"lpt")) && digit(3) && stem(4))
}

pub fn markdown_files(directory: &Path) -> Vec<Vec<u16>> {
    let nocase = cfg!(any(windows, target_os = "macos"));
    let mut found = Vec::new();
    walk(directory, &mut Vec::new(), &mut found, &|name| {
        markdown_name(name, nocase)
    });
    found
}

pub fn conflict_copies(directory: &Path) -> Vec<Vec<u16>> {
    let mut found = Vec::new();
    walk(directory, &mut Vec::new(), &mut found, &is_conflict_copy);
    found.sort();
    found
}

pub fn is_conflict_copy(name: &[u16]) -> bool {
    contains_ascii(name, b"conflicted copy")
        || contains_ascii(name, b"(conflict")
        || contains_ascii(name, b".sync-conflict-")
        || one_drive_conflict(name)
}

fn one_drive_conflict(name: &[u16]) -> bool {
    let upper_or_digit = |unit: &u16| {
        (b'A' as u16..=b'Z' as u16).contains(unit) || (b'0' as u16..=b'9' as u16).contains(unit)
    };
    let digit = |unit: &u16| (b'0' as u16..=b'9' as u16).contains(unit);
    let tail = |at: usize| {
        at == name.len()
            || (name[at] == DOT && at + 1 < name.len() && !name[at + 1..].contains(&DOT))
    };
    (0..name.len()).any(|start| {
        let rest = &name[start..];
        let skip = [&b"-DESKTOP-"[..], &b"-LAPTOP-"[..]]
            .iter()
            .find(|word| {
                rest.len() >= word.len()
                    && rest
                        .iter()
                        .zip(word.iter())
                        .all(|(unit, byte)| *unit == *byte as u16)
            })
            .map(|word| word.len());
        let Some(skip) = skip else {
            return false;
        };
        let run = rest[skip..]
            .iter()
            .take_while(|unit| upper_or_digit(unit))
            .count();
        if run < 4 {
            return false;
        }
        let after = start + skip + run;
        let digits = name[after..]
            .get(1..)
            .map_or(0, |more| more.iter().take_while(|unit| digit(unit)).count());
        (name.get(after) == Some(&DASH) && digits > 0 && tail(after + 1 + digits)) || tail(after)
    })
}

fn line_break(unit: u16) -> bool {
    matches!(unit, 0x0A | 0x0D | 0x2028 | 0x2029)
}

pub fn title_from_body(body: &[u16]) -> Vec<u16> {
    let mut start = 0;
    while start <= body.len() {
        let end = body[start..]
            .iter()
            .position(|unit| line_break(*unit))
            .map_or(body.len(), |at| start + at);
        if let Some(heading) = heading(&body[start..end]) {
            return finish_heading(heading);
        }
        start = end + 1;
    }
    Vec::new()
}

fn heading(line: &[u16]) -> Option<&[u16]> {
    let spaces = line.iter().take_while(|unit| **unit == SPACE).count();
    if spaces > 3 || line.get(spaces) != Some(&HASH) {
        return None;
    }
    let gap = line[spaces + 1..]
        .iter()
        .take_while(|unit| **unit == SPACE || **unit == TAB)
        .count();
    (gap > 0).then(|| &line[spaces + 1 + gap..])
}

fn finish_heading(heading: &[u16]) -> Vec<u16> {
    let text = trim_end(&heading[..heading.len().min(HEADING_LIMIT)]);
    let mut end = text.len();
    while end > 0 && text[end - 1] == HASH {
        end -= 1;
    }
    let closed = end == 0 || text[end - 1] == SPACE || text[end - 1] == TAB;
    let kept = if closed { &text[..end] } else { text };
    trim_end(trim_start(kept)).to_vec()
}

fn trim_end(text: &[u16]) -> &[u16] {
    let end = text
        .iter()
        .rposition(|unit| !space(*unit))
        .map_or(0, |at| at + 1);
    &text[..end]
}

fn trim_start(text: &[u16]) -> &[u16] {
    let start = text
        .iter()
        .position(|unit| !space(*unit))
        .unwrap_or(text.len());
    &text[start..]
}

struct Needle<'a> {
    units: &'a [u16],
    text: Option<String>,
}

impl<'a> Needle<'a> {
    fn new(units: &'a [u16]) -> Needle<'a> {
        Needle {
            units,
            text: String::from_utf16(units).ok(),
        }
    }
}

enum Text {
    Utf8(String),
    Wide(Vec<u16>),
}

impl Text {
    fn new(units: Vec<u16>) -> Text {
        match String::from_utf16(&units) {
            Ok(text) => Text::Utf8(text),
            Err(_) => Text::Wide(units),
        }
    }

    fn find(&self, needle: &Needle) -> Option<usize> {
        match (self, &needle.text) {
            (Text::Utf8(text), Some(wanted)) => find_bytes(text.as_bytes(), wanted.as_bytes()),
            (Text::Utf8(_), None) => None,
            (Text::Wide(units), _) => find(units, needle.units),
        }
    }

    fn contains(&self, needle: &Needle) -> bool {
        match (self, &needle.text) {
            (Text::Utf8(text), Some(wanted)) => {
                find_bytes(text.as_bytes(), wanted.as_bytes()).is_some()
            }
            (Text::Utf8(_), None) => false,
            (Text::Wide(units), _) => contains(units, needle.units),
        }
    }

    fn units_before(&self, at: usize) -> usize {
        match self {
            Text::Utf8(text) => text[..at].encode_utf16().count(),
            Text::Wide(_) => at,
        }
    }
}

const ONES: u64 = 0x0101_0101_0101_0101;
const HIGH: u64 = 0x8080_8080_8080_8080;
const LOW_SEVEN: u64 = 0x7F7F_7F7F_7F7F_7F7F;

fn zero_bytes(word: u64) -> u64 {
    !(((word & LOW_SEVEN) + LOW_SEVEN) | word) & HIGH
}

fn word_at(bytes: &[u8], at: usize) -> u64 {
    let mut word = [0u8; 8];
    word.copy_from_slice(&bytes[at..at + 8]);
    u64::from_le_bytes(word)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    let size = needle.len();
    if size == 0 {
        return Some(0);
    }
    let last_start = haystack.len().checked_sub(size)?;
    let (head, tail) = (needle[0], needle[size - 1]);
    let first = ONES * head as u64;
    let last = ONES * tail as u64;
    let matches = |at: usize| haystack[at..at + size] == *needle;
    let mut at = 0;
    while at + 7 <= last_start {
        let mut mask = zero_bytes(word_at(haystack, at) ^ first)
            & zero_bytes(word_at(haystack, at + size - 1) ^ last);
        while mask != 0 {
            let candidate = at + (mask.trailing_zeros() / 8) as usize;
            if matches(candidate) {
                return Some(candidate);
            }
            mask &= mask - 1;
        }
        at += 8;
    }
    (at..=last_start).find(|candidate| {
        haystack[*candidate] == head
            && haystack[candidate + size - 1] == tail
            && matches(*candidate)
    })
}

fn contains(haystack: &[u16], needle: &[u16]) -> bool {
    find(haystack, needle).is_some()
}

pub(crate) fn find(haystack: &[u16], needle: &[u16]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    let last = haystack.len().checked_sub(needle.len())?;
    let first = needle[0];
    let mut at = 0;
    while at <= last {
        at += haystack[at..=last].iter().position(|unit| *unit == first)?;
        if haystack[at..at + needle.len()] == *needle {
            return Some(at);
        }
        at += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn units(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    fn title(body: &str) -> String {
        String::from_utf16(&title_from_body(&units(body))).unwrap()
    }

    #[test]
    fn takes_the_title_from_the_first_heading_line() {
        assert_eq!(title("intro\n# Plan ##\nbody"), "Plan");
        assert_eq!(title("   # Spaced #   \n"), "Spaced");
        assert_eq!(title("    # four spaces\n## two"), "");
        assert_eq!(title("#no gap\n#\tTabbed#"), "Tabbed#");
        assert_eq!(title("#  \n# Later"), "");
        assert_eq!(title("a\r# CR line\r\n"), "CR line");
        assert_eq!(title("# C# notes #"), "C# notes");
        assert_eq!(title("no heading"), "");
    }

    #[test]
    fn filters_paths_like_the_typescript_rules() {
        for ok in ["Ideas.md", "Acme API/Auth redesign.md", "a/b/c.MD"] {
            assert!(is_page_path(&units(ok)), "{ok}");
        }
        for bad in [
            "",
            "a/../b.md",
            "/abs.md",
            "a\\b.md",
            "notes.txt",
            ".history/x.md",
            "a/.hidden.md",
            "trailing./x.md",
            " lead.md",
            "con.md",
            "COM1.md",
            "a//b.md",
            "what?.md",
        ] {
            assert!(!is_page_path(&units(bad)), "{bad}");
        }
        assert!(is_page_path(&units("console.md")));
        assert!(!listed(&units("Acme/log/laptop.md"), true));
        assert!(listed(&units("Acme/log/laptop.md"), false));
        assert!(listed(&units("Acme/LOG.md"), true));
    }

    #[test]
    fn recognises_sync_conflict_copies() {
        for name in [
            "Plan (conflicted copy 2026-11-02).md",
            "Plan (Conflict 1).md",
            "Plan.sync-conflict-20261102-101010-ABCDEF.md",
            "Plan-DESKTOP-AB12.md",
            "Plan-LAPTOP-AB12CD-3.md",
            "Plan-DESKTOP-AB12",
        ] {
            assert!(is_conflict_copy(&units(name)), "{name}");
        }
        for name in [
            "Plan.md",
            "Plan-DESKTOP-AB1.md",
            "Plan-desktop-AB12.md",
            "Plan-DESKTOP-AB12x.md",
            "Plan-DESKTOP-AB12.a.md",
        ] {
            assert!(!is_conflict_copy(&units(name)), "{name}");
        }
    }

    #[test]
    fn finds_bytes_like_str_find() {
        let mut seed = 7u64;
        let mut next = |limit: u64| {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 33) % limit
        };
        for _ in 0..20_000 {
            let hay: Vec<u8> = (0..next(40))
                .map(|_| b"aab\x80\xff"[next(5) as usize])
                .collect();
            let needle: Vec<u8> = (0..next(5))
                .map(|_| b"aab\x80\xff"[next(5) as usize])
                .collect();
            let expected = (0..=hay.len().saturating_sub(needle.len()))
                .find(|at| hay.len() >= needle.len() && hay[*at..*at + needle.len()] == *needle);
            assert_eq!(find_bytes(&hay, &needle), expected, "{hay:?} {needle:?}");
        }
    }

    #[test]
    fn finds_substrings_like_index_of() {
        assert_eq!(find(&units("abcabc"), &units("ca")), Some(2));
        assert_eq!(find(&units("abc"), &units("abcd")), None);
        assert_eq!(find(&units("aab"), &units("ab")), Some(1));
        assert_eq!(find(&units(""), &units("")), Some(0));
    }
}
