use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use super::card;
use super::store::{Location, StoreError};
use crate::frontmatter;

const CARD_LIMIT: u64 = 1024 * 1024;
const BOM: u16 = 0xFEFF;

pub enum Found {
    Cached(u32),
    Fresh {
        stamp: u32,
        info: Result<String, &'static str>,
    },
    Skipped(&'static str),
}

struct Entry {
    path: String,
    modified: i64,
    size: u64,
    stamp: u32,
}

#[derive(Default)]
pub struct Cards {
    cache: HashMap<PathBuf, Entry>,
    next: u32,
    responses: bool,
}

fn milliseconds(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(after) => after.as_millis() as i64,
        Err(before) => -(before.duration().as_millis() as i64),
    }
}

fn folded(name: &str, literal: &str) -> bool {
    if cfg!(any(target_os = "macos", windows)) {
        name.eq_ignore_ascii_case(literal)
    } else {
        name == literal
    }
}

fn prefixed(name: &str, prefix: &str) -> bool {
    name.len() >= prefix.len()
        && name.is_char_boundary(prefix.len())
        && folded(&name[..prefix.len()], prefix)
}

fn suffixed(name: &str, suffix: &str) -> bool {
    name.len() >= suffix.len()
        && name.is_char_boundary(name.len() - suffix.len())
        && folded(&name[name.len() - suffix.len()..], suffix)
}

fn names(directory: &Path) -> Vec<String> {
    let mut found: Vec<String> = fs::read_dir(directory)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    found.sort();
    found
}

fn is_dir(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|meta| meta.is_dir())
}

fn is_listed_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok() && !is_dir(path)
}

fn literal(directory: &Path, relative: &str, name: &str) -> Vec<(PathBuf, String)> {
    names(directory)
        .into_iter()
        .filter(|found| folded(found, name))
        .map(|found| {
            let next = if relative.is_empty() {
                found.clone()
            } else {
                format!("{relative}/{found}")
            };
            (directory.join(&found), next)
        })
        .collect()
}

fn project_dirs(directory: &Path, relative: &str) -> Vec<(PathBuf, String)> {
    names(directory)
        .into_iter()
        .filter(|name| prefixed(name, "project_") && is_dir(&directory.join(name)))
        .map(|name| (directory.join(&name), format!("{relative}/{name}")))
        .collect()
}

fn card_files(directory: &Path, relative: &str) -> Vec<String> {
    literal(directory, relative, "project.md")
        .into_iter()
        .filter(|(path, _)| is_listed_file(path))
        .map(|(_, relative)| relative)
        .collect()
}

pub fn find(root: &Path) -> Vec<String> {
    let mut found = Vec::new();
    for (tenon, tenon_relative) in literal(root, "", ".tenon") {
        for (projects, relative) in literal(&tenon, &tenon_relative, "projects") {
            for (folder, folder_relative) in project_dirs(&projects, &relative) {
                found.extend(card_files(&folder, &folder_relative));
            }
        }
    }
    for (projects, relative) in literal(root, "", "projects") {
        for name in names(&projects) {
            let path = projects.join(&name);
            if prefixed(&name, "project_")
                && suffixed(&name, ".md")
                && name.len() >= 11
                && is_listed_file(&path)
            {
                found.push(format!("{relative}/{name}"));
            }
        }
        for (folder, folder_relative) in project_dirs(&projects, &relative) {
            found.extend(card_files(&folder, &folder_relative));
        }
    }
    found
}

impl Cards {
    pub fn for_responses() -> Cards {
        Cards {
            responses: true,
            ..Cards::default()
        }
    }

    pub fn forget(&mut self, canonical: &Path) {
        self.cache.remove(canonical);
    }

    pub fn scan(&mut self, directory: &Path) -> Result<Vec<(String, Found)>, StoreError> {
        let location = Location::open(directory)?;
        let mut cache = std::mem::take(&mut self.cache);
        let mut out = Vec::new();
        for path in find(directory) {
            let found = self.load(&location, directory, &path, &mut cache);
            out.push((path, found));
        }
        Ok(out)
    }

    fn load(
        &mut self,
        location: &Location,
        directory: &Path,
        path: &str,
        cache: &mut HashMap<PathBuf, Entry>,
    ) -> Found {
        let target = match location.resolve(path, directory) {
            Ok(target) => target.canonical,
            Err(StoreError::Path(_)) => return Found::Skipped("LocationMutation.PathError"),
            Err(_) => return Found::Skipped("PlatformError"),
        };
        let meta = match fs::metadata(&target) {
            Ok(meta) => meta,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Found::Skipped("BrainProject.NotFoundError")
            }
            Err(_) => return Found::Skipped("PlatformError"),
        };
        let modified = meta.modified().map(milliseconds).unwrap_or(0);
        let size = meta.len();
        if let Some(entry) = cache.remove(&target) {
            if meta.is_file()
                && modified > 0
                && entry.path == path
                && entry.modified == modified
                && entry.size == size
            {
                let stamp = entry.stamp;
                self.cache.insert(target, entry);
                return Found::Cached(stamp);
            }
        }
        if size > CARD_LIMIT {
            return Found::Skipped("BrainProject.InvalidError");
        }
        let bytes = match fs::read(&target) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Found::Skipped("BrainProject.NotFoundError")
            }
            Err(_) => return Found::Skipped("PlatformError"),
        };
        let units: Vec<u16> = String::from_utf8_lossy(&bytes).encode_utf16().collect();
        let source = units.strip_prefix(&[BOM]).unwrap_or(&units);
        let loaded = match frontmatter::load(source) {
            Ok(loaded) => loaded,
            Err(_) => return Found::Skipped("BrainProject.InvalidError"),
        };
        let info = card::decode_data(&loaded.data, &loaded.graph, &source[loaded.content..], path)
            .map(|card| {
                if self.responses {
                    card::response_json(&card)
                } else {
                    card::info_json(&card)
                }
            })
            .map_err(|_| "BrainProject.InvalidError");
        let stamp = self.next;
        self.next = self.next.wrapping_add(1);
        if modified > 0 {
            self.cache.insert(
                target,
                Entry {
                    path: path.to_string(),
                    modified,
                    size,
                    stamp,
                },
            );
        }
        Found::Fresh { stamp, info }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_cards_in_every_layout() {
        let root = std::env::temp_dir().join(format!("tenon-cards-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for dir in [
            ".tenon/projects/project_A",
            "projects/project_B",
            "projects/other",
            ".tenon/projects/project_D",
        ] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::write(
            root.join(".tenon/projects/project_A/project.md"),
            "---\nid: project_A\n---\nbody\n",
        )
        .unwrap();
        fs::write(root.join("projects/project_B/project.md"), "x").unwrap();
        fs::write(root.join("projects/project_C.md"), "x").unwrap();
        fs::write(root.join("projects/other/project.md"), "x").unwrap();
        fs::write(root.join("projects/project_.md"), "x").unwrap();
        fs::create_dir_all(root.join(".tenon/projects/project_D/project.md")).unwrap();
        assert_eq!(
            find(&root),
            vec![
                ".tenon/projects/project_A/project.md",
                "projects/project_.md",
                "projects/project_C.md",
                "projects/project_B/project.md",
            ]
        );
        let mut cards = Cards::default();
        let first = cards.scan(&root).unwrap();
        assert!(matches!(first[0].1, Found::Fresh { .. }));
        let second = cards.scan(&root).unwrap();
        assert!(matches!(second[0].1, Found::Cached(_)));
        let _ = fs::remove_dir_all(&root);
    }
}
