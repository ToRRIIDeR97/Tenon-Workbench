use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use super::vault_index::{conflict_copies, Hit, Index, Skip};
use super::vault_pages::{self, trim, ByFolder, Projects};
use super::vault_project::{self, Item};
use super::wiki_links::{lowercase, page_keys, space};
use crate::json::{js_number, write_string};
use crate::planner::store::StoreError;
use crate::yaml::value::encode_units;

const PROPERTIES: &str = ",\"properties\":{";

pub type Skipped = Vec<(String, &'static str)>;

struct Entry {
    path: Vec<u16>,
    title: Vec<u16>,
    json: String,
}

pub struct Reader {
    directory: PathBuf,
    index: Index,
    entries: HashMap<u32, Entry>,
}

fn units(value: &str) -> Vec<u16> {
    value.encode_utf16().collect()
}

fn with_project(json: &str, project: Option<&str>) -> String {
    let at = json.find(PROPERTIES).unwrap_or(json.len());
    let mut out = String::with_capacity(json.len() + 48);
    out.push_str(&json[..at]);
    push_project(&mut out, project);
    out.push_str(&json[at..]);
    out
}

fn push_project(out: &mut String, project: Option<&str>) {
    out.push_str(",\"projectId\":");
    match project {
        Some(id) => encode_units(out, &units(id)),
        None => out.push_str("null"),
    }
}

fn joined(items: impl Iterator<Item = String>) -> String {
    format!("[{}]", items.collect::<Vec<_>>().join(","))
}

impl Reader {
    pub fn new(directory: &Path) -> Reader {
        Reader {
            directory: directory.to_path_buf(),
            index: Index::new(&directory.to_string_lossy()),
            entries: HashMap::new(),
        }
    }

    fn refresh(&mut self) -> (ByFolder, Skipped) {
        let by_folder = Projects::scan(&self.directory).by_folder();
        let owners: Vec<(Vec<u16>, Vec<u16>)> = self
            .index
            .folders()
            .into_iter()
            .filter_map(|name| {
                let id = units(by_folder.get(&String::from_utf16_lossy(&name))?);
                Some((name, id))
            })
            .collect();
        self.index.forget_recent();
        let scan = self.index.refresh(&owners);
        for page in scan.fresh {
            let Some((path, title)) = self.index.identity(page.stamp) else {
                continue;
            };
            let entry = Entry {
                path: path.to_vec(),
                title: title.to_vec(),
                json: page.info,
            };
            self.entries.insert(page.stamp, entry);
        }
        if scan.changed {
            let live: HashSet<u32> = scan.live.into_iter().collect();
            self.entries.retain(|stamp, _| live.contains(stamp));
        }
        let skipped = scan
            .skipped
            .into_iter()
            .map(|(path, skip)| (String::from_utf16_lossy(&path), Skip::tag(skip)))
            .collect();
        (by_folder, skipped)
    }

    pub fn list(&mut self, project: Option<&str>, search: Option<&str>) -> (String, Skipped) {
        let query = lowercase(trim(&units(search.unwrap_or_default())));
        let (by_folder, skipped) = self.refresh();
        let project = project.map(units);
        let found = self.index.list(project.as_deref(), &query);
        let json = joined(found.iter().filter_map(|stamp| {
            let entry = self.entries.get(stamp)?;
            Some(with_project(&entry.json, owner(&entry.path, &by_folder)))
        }));
        (json, skipped)
    }

    pub fn backlinks(&mut self, path: &str) -> Result<(String, Skipped), StoreError> {
        let relative = checked(path)?;
        let page = vault_pages::read_page(&self.directory, relative, &ByFolder::empty())?;
        let exclude = units(relative);
        let keys = page_keys(&exclude, &page.info.title);
        let (by_folder, skipped) = self.refresh();
        let found = self.index.linking(&keys, &exclude);
        let json = joined(found.iter().filter_map(|hit| self.hit(hit, &by_folder)));
        Ok((json, skipped))
    }

    fn hit(&self, hit: &Hit, by_folder: &ByFolder) -> Option<String> {
        let entry = self.entries.get(&hit.stamp)?;
        let mut out = String::from("{\"path\":");
        encode_units(&mut out, &entry.path);
        out.push_str(",\"title\":");
        encode_units(&mut out, &entry.title);
        push_project(&mut out, owner(&entry.path, by_folder));
        out.push_str(",\"snippet\":");
        encode_units(&mut out, &hit.snippet);
        out.push('}');
        Some(out)
    }
}

fn owner<'a>(path: &[u16], by_folder: &'a ByFolder) -> Option<&'a str> {
    let slash = path.iter().position(|unit| *unit == u16::from(b'/'))?;
    by_folder.get(&String::from_utf16_lossy(&path[..slash]))
}

pub(super) fn checked(path: &str) -> Result<&str, StoreError> {
    if vault_pages::is_path(path) {
        return Ok(path);
    }
    Err(StoreError::Invalid("invalid_path"))
}

pub fn is_workspace(directory: &Path, id: &str) -> bool {
    let read = super::vault_files::read_small(&directory.join("workspace.json"), 64 * 1024);
    let Ok(Some(bytes)) = read else {
        return false;
    };
    vault_pages::workspace_id(&String::from_utf8_lossy(&bytes)).as_deref() == Some(id)
}

pub fn page(directory: &Path, path: &str) -> Result<String, StoreError> {
    let relative = checked(path)?;
    let by_folder = Projects::scan(directory).by_folder();
    vault_pages::page_json(&vault_pages::read_page(directory, relative, &by_folder)?)
}

pub fn history(directory: &Path, path: &str, revision: Option<&str>) -> Result<String, StoreError> {
    let relative = checked(path)?;
    match revision {
        Some(revision) => vault_pages::version(directory, relative, revision),
        None => vault_pages::history(directory, relative),
    }
}

pub(super) fn folder(directory: &Path, project: &str) -> Option<String> {
    if !vault_pages::is_project_id(project) {
        return None;
    }
    Projects::scan(directory)
        .folder(project)
        .map(str::to_string)
}

pub fn timeline(directory: &Path, project: &str) -> Option<String> {
    let read = vault_project::read_timeline(directory, &folder(directory, project)?).ok()?;
    if read.damaged {
        return None;
    }
    timeline_text(project, &read.revision, &read.items)
}

pub(super) fn timeline_text(project: &str, revision: &str, items: &[Item]) -> Option<String> {
    let (done, tasks) = vault_project::progress(items);
    let progress = if tasks == 0 {
        0.0
    } else {
        done as f64 / tasks as f64
    };
    let mut out = b"{\"projectId\":".to_vec();
    write_string(&mut out, project);
    out.extend_from_slice(b",\"revision\":");
    write_string(&mut out, revision);
    out.extend_from_slice(b",\"items\":");
    out.extend_from_slice(&vault_project::items_compact(items));
    out.extend_from_slice(format!(",\"progress\":{}}}", js_number(progress)).as_bytes());
    String::from_utf8(out).ok()
}

pub fn log(directory: &Path, project: &str) -> Option<String> {
    let log = vault_project::read_log(directory, &folder(directory, project)?).ok()?;
    if !log.skipped.is_empty() {
        return None;
    }
    let mut out = b"[".to_vec();
    for (at, line) in log.lines.iter().enumerate() {
        if at > 0 {
            out.push(b',');
        }
        for (name, value) in [
            ("{\"at\":", &line.at),
            (",\"author\":", &line.author),
            (",\"text\":", &line.text),
            (",\"machine\":", &line.machine),
        ] {
            out.extend_from_slice(name.as_bytes());
            write_string(&mut out, value);
        }
        out.push(b'}');
    }
    out.push(b']');
    String::from_utf8(out).ok()
}

pub fn conflicts(directory: &Path) -> String {
    joined(conflict_copies(directory).into_iter().map(|path| {
        let mut out = String::from("{\"path\":");
        encode_units(&mut out, &path);
        out.push_str(",\"original\":");
        encode_units(&mut out, &conflict_original(&path));
        out.push('}');
        out
    }))
}

pub fn conflict_original(path: &[u16]) -> Vec<u16> {
    let split = path
        .iter()
        .rposition(|unit| *unit == u16::from(b'/'))
        .map_or(0, |at| at + 1);
    let mut name = path[split..].to_vec();
    for cut in [conflicted_copy, sync_conflict, one_drive] {
        if let Some((start, end)) = cut(&name) {
            name.drain(start..end);
        }
    }
    let mut out = path[..split].to_vec();
    out.extend_from_slice(trim(&name));
    out
}

fn find_word(name: &[u16], word: &str, from: usize) -> Option<usize> {
    let word = word.as_bytes();
    (from..(name.len() + 1).saturating_sub(word.len())).find(|at| {
        name[*at..*at + word.len()]
            .iter()
            .zip(word)
            .all(|(unit, byte)| {
                u8::try_from(*unit).is_ok_and(|unit| unit.eq_ignore_ascii_case(byte))
            })
    })
}

fn conflicted_copy(name: &[u16]) -> Option<(usize, usize)> {
    let open = u16::from(b'(');
    let close = u16::from(b')');
    (0..name.len())
        .filter(|at| name[*at] == open)
        .find_map(|at| {
            let end = at
                + 1
                + name[at + 1..]
                    .iter()
                    .position(|unit| *unit == open || *unit == close)?;
            if name[end] != close || find_word(&name[at + 1..end], "conflict", 0).is_none() {
                return None;
            }
            let start = name[..at]
                .iter()
                .rposition(|unit| !space(*unit))
                .map_or(0, |last| last + 1);
            Some((start, end + 1))
        })
}

fn sync_conflict(name: &[u16]) -> Option<(usize, usize)> {
    const MARK: &str = ".sync-conflict-";
    let start = find_word(name, MARK, 0)?;
    let from = start + MARK.len();
    let end = name[from..]
        .iter()
        .position(|unit| *unit == u16::from(b'.'))
        .map_or(name.len(), |at| from + at);
    Some((start, end))
}

fn one_drive(name: &[u16]) -> Option<(usize, usize)> {
    let run = |from: usize, keep: fn(&u8) -> bool| {
        name[from..]
            .iter()
            .take_while(|unit| u8::try_from(**unit).is_ok_and(|byte| keep(&byte)))
            .count()
    };
    (0..name.len()).find_map(|start| {
        let from = ["-DESKTOP-", "-LAPTOP-"].iter().find_map(|mark| {
            name[start..]
                .starts_with(&units(mark))
                .then_some(start + mark.len())
        })?;
        let host = run(from, |byte| {
            byte.is_ascii_uppercase() || byte.is_ascii_digit()
        });
        if host < 4 {
            return None;
        }
        let mut end = from + host;
        if name.get(end) == Some(&u16::from(b'-')) {
            let digits = run(end + 1, u8::is_ascii_digit);
            if digits > 0 {
                end += 1 + digits;
            }
        }
        let rest = &name[end..];
        let dot = u16::from(b'.');
        let suffix =
            rest.is_empty() || (rest.len() > 1 && rest[0] == dot && !rest[1..].contains(&dot));
        suffix.then_some((start, end))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn original(path: &str) -> String {
        String::from_utf16_lossy(&conflict_original(&units(path)))
    }

    #[test]
    fn names_the_page_a_conflict_copy_came_from() {
        for (copy, page) in [
            ("Plan (conflicted copy 2026-11-02).md", "Plan.md"),
            ("Acme/Plan (Ana's conflicted copy).md", "Acme/Plan.md"),
            ("Plan (Conflict 1).md", "Plan.md"),
            ("Plan (a) (conflict).md", "Plan (a).md"),
            ("Plan.sync-conflict-20261102-101010-ABCDEF.md", "Plan.md"),
            ("Plan-DESKTOP-AB12CD.md", "Plan.md"),
            ("Plan-LAPTOP-AB12-2.md", "Plan.md"),
            ("Plan-DESKTOP-AB1.md", "Plan-DESKTOP-AB1.md"),
            ("Plan-DESKTOP-AB12.x.md", "Plan-DESKTOP-AB12.x.md"),
        ] {
            assert_eq!(original(copy), page, "{copy}");
        }
    }

    #[test]
    fn reads_what_changed_since_the_last_listing() {
        let base = std::env::temp_dir().join(format!("tenon-vault-read-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("Acme/log")).unwrap();
        std::fs::write(
            base.join("workspace.json"),
            r#"{"version":1,"id":"workspace_1","name":"W"}"#,
        )
        .unwrap();
        std::fs::write(
            base.join("Acme/project.json"),
            r#"{"version":1,"id":"project_A1","name":"Acme"}"#,
        )
        .unwrap();
        std::fs::write(base.join("Home.md"), "# Home\nSee [[Plan]]").unwrap();
        std::fs::write(base.join("Acme/Plan.md"), "# Plan\none").unwrap();
        std::fs::write(
            base.join("Acme/log/m.md"),
            "- 2026-01-02T03:04:05.000Z · Ana · Hi\n",
        )
        .unwrap();
        assert!(is_workspace(&base, "workspace_1"));
        assert!(!is_workspace(&base, "workspace_2"));
        let mut reader = Reader::new(&base);
        let (all, skipped) = reader.list(None, None);
        assert!(skipped.is_empty());
        assert!(
            all.contains(
                r#""path":"Acme/Plan.md","title":"Plan","projectId":"project_A1","properties":{}"#
            ),
            "{all}"
        );
        assert!(
            all.contains(r#""path":"Home.md","title":"Home","projectId":null"#),
            "{all}"
        );
        assert!(
            reader
                .list(Some("project_A1"), None)
                .0
                .matches("\"path\"")
                .count()
                == 1
        );
        std::fs::write(base.join("Acme/Plan.md"), "# Plan\ntwo").unwrap();
        assert!(reader.list(None, Some(" TWO ")).0.contains("Acme/Plan.md"));
        assert_eq!(reader.list(None, Some("one")).0, "[]");
        assert!(reader
            .backlinks("Acme/Plan.md")
            .unwrap()
            .0
            .contains(r#"{"path":"Home.md","title":"Home","projectId":null,"snippet":"#));
        assert!(page(&base, "../x.md").is_err());
        assert_eq!(
            log(&base, "project_A1").unwrap(),
            r#"[{"at":"2026-01-02T03:04:05.000Z","author":"Ana","text":"Hi","machine":"m"}]"#
        );
        assert_eq!(
            timeline(&base, "project_A1").unwrap(),
            r#"{"projectId":"project_A1","revision":"new","items":[],"progress":0}"#
        );
        assert!(timeline(&base, "project_NONE").is_none());
        std::fs::remove_dir_all(&base).unwrap();
    }
}
