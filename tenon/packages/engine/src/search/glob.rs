use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use globset::GlobBuilder;

use crate::planner::store::normalize;

const NO_CASE: bool = cfg!(any(windows, target_os = "macos"));

fn alternatives(pattern: &str) -> Vec<String> {
    let mut depth = 0;
    let mut start = 0;
    let mut cuts = Vec::new();
    let mut escaped = false;
    for (index, letter) in pattern.char_indices() {
        match letter {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            '{' => {
                if depth == 0 {
                    start = index;
                    cuts.clear();
                }
                depth += 1;
            }
            ',' if depth == 1 => cuts.push(index),
            '}' if depth > 0 => {
                depth -= 1;
                if depth > 0 || cuts.is_empty() {
                    continue;
                }
                cuts.push(index);
                let mut from = start + 1;
                let mut found = Vec::new();
                for cut in &cuts {
                    let choice = &pattern[from..*cut];
                    let whole = format!("{}{choice}{}", &pattern[..start], &pattern[index + 1..]);
                    found.extend(alternatives(&whole));
                    from = cut + 1;
                }
                return found;
            }
            _ => {}
        }
    }
    vec![pattern.to_owned()]
}

fn matches(part: &str, name: &str, dot: bool) -> bool {
    if name.starts_with('.') && !part.starts_with('.') && !dot {
        return false;
    }
    let mut plain = String::new();
    let mut escaped = false;
    for letter in part.chars() {
        if !escaped && matches!(letter, '{' | '}') {
            plain.push('\\');
        }
        escaped = letter == '\\' && !escaped;
        plain.push(letter);
    }
    let glob = GlobBuilder::new(&plain)
        .literal_separator(true)
        .backslash_escape(true)
        .case_insensitive(NO_CASE)
        .build();
    glob.map_or(part == name, |glob| glob.compile_matcher().is_match(name))
}

fn is_literal(part: &str) -> bool {
    !part.contains(['*', '?', '[', '\\'])
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Options {
    pub dot: bool,
    pub follow: bool,
}

impl Options {
    fn is_folder(self, path: &Path) -> bool {
        let meta = if self.follow {
            fs::metadata(path)
        } else {
            fs::symlink_metadata(path)
        };
        meta.is_ok_and(|meta| meta.is_dir())
    }

    fn is_loop(self, path: &Path) -> bool {
        self.follow
            && path.is_symlink()
            && match (path.canonicalize(), path.parent().map(Path::canonicalize)) {
                (Ok(target), Some(Ok(parent))) => parent.starts_with(target),
                _ => false,
            }
    }
}

fn names(folder: &Path) -> Vec<(String, PathBuf)> {
    let entries = fs::read_dir(folder).into_iter().flatten().flatten();
    entries
        .map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (name, entry.path())
        })
        .collect()
}

struct Walk<'a> {
    parts: &'a [&'a str],
    options: Options,
    found: &'a mut BTreeSet<PathBuf>,
}

impl Walk<'_> {
    fn enter(&mut self, path: &Path, at: usize) {
        if at < self.parts.len() {
            self.visit(path, at);
        } else if fs::symlink_metadata(path).is_ok() && !self.options.is_folder(path) {
            self.found.insert(path.to_path_buf());
        }
    }

    fn visit(&mut self, folder: &Path, at: usize) {
        let part = self.parts[at];
        if part == "**" {
            self.descend(folder, at);
            return;
        }
        if is_literal(part) {
            self.enter(&normalize(&folder.join(part)), at + 1);
            return;
        }
        for (name, path) in names(folder) {
            if matches(part, &name, self.options.dot) {
                self.enter(&path, at + 1);
            }
        }
    }

    fn descend(&mut self, folder: &Path, at: usize) {
        let last = at + 1 == self.parts.len();
        if !last {
            self.visit(folder, at + 1);
        }
        for (name, path) in names(folder) {
            if name.starts_with('.') && !self.options.dot {
                continue;
            }
            if last {
                self.enter(&path, at + 1);
            }
            if self.options.is_loop(&path) {
                continue;
            }
            if self.options.is_folder(&path) {
                self.descend(&path, at);
            } else if at > 0 && !last && path.is_dir() {
                self.visit(&path, at + 1);
            }
        }
    }
}

pub fn glob(folder: &Path, pattern: &str, options: Options) -> Vec<PathBuf> {
    let mut found = BTreeSet::new();
    if !folder.exists() {
        return Vec::new();
    }
    for pattern in alternatives(pattern) {
        if pattern.ends_with('/') {
            continue;
        }
        let mut parts: Vec<_> = pattern.split('/').collect();
        parts.retain(|part| !matches!(*part, "" | "."));
        parts.dedup_by(|next, last| *next == "**" && *last == "**");
        if parts.is_empty() {
            continue;
        }
        let mut walk = Walk {
            parts: &parts,
            options,
            found: &mut found,
        };
        walk.visit(folder, 0);
    }
    found.into_iter().collect()
}
