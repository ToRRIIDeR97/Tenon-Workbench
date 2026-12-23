use std::path::{Component, Path, PathBuf, MAIN_SEPARATOR_STR};

use tenon_engine::planner::store::{canonical, normalize, windows_path};

#[derive(Clone, Copy, Debug)]
pub struct Folder<'a> {
    pub directory: &'a str,
    pub worktree: &'a str,
}

fn text(path: PathBuf) -> String {
    path.to_string_lossy().into_owned()
}

fn absolute(path: &str) -> PathBuf {
    normalize(&std::path::absolute(path).unwrap_or_else(|_| PathBuf::from(path)))
}

pub fn resolve(base: &str, path: &str) -> String {
    text(normalize(&absolute(base).join(path)))
}

pub fn from_directory(base: &str, path: &str) -> String {
    if Path::new(path).is_absolute() {
        return path.to_owned();
    }
    let joined = resolve(base, path);
    let trailing = path.ends_with('/') || (cfg!(windows) && path.ends_with('\\'));
    if trailing && !joined.ends_with(MAIN_SEPARATOR_STR) {
        return joined + MAIN_SEPARATOR_STR;
    }
    joined
}

fn same(left: Component, right: Component) -> bool {
    let folded = |part: Component| part.as_os_str().to_string_lossy().to_lowercase();
    left == right || (cfg!(windows) && folded(left) == folded(right))
}

pub fn relative(from: &str, to: &str) -> String {
    let (from, to) = (absolute(from), absolute(to));
    let shared = from
        .components()
        .zip(to.components())
        .take_while(|(left, right)| same(*left, *right))
        .count();
    if shared == 0 {
        return text(to);
    }
    let up = from.components().skip(shared).map(|_| Component::ParentDir);
    text(up.chain(to.components().skip(shared)).collect())
}

pub fn slashed(path: &str) -> String {
    path.replace('\\', "/")
}

pub(crate) fn contains(parent: &str, child: &str) -> bool {
    let path = relative(parent, child);
    let first = Path::new(&path).components().next();
    first != Some(Component::ParentDir) && !Path::new(&path).is_absolute()
}

pub fn system_path(path: &str) -> String {
    if !cfg!(windows) {
        return path.to_owned();
    }
    let resolved = absolute(&windows_path(path));
    text(canonical(&resolved).unwrap_or(resolved))
}

fn real(path: &str) -> String {
    let path = absolute(path);
    for parent in path.ancestors() {
        if let Ok(found) = canonical(parent) {
            let rest = path.strip_prefix(parent).unwrap_or(Path::new(""));
            return text(if rest.as_os_str().is_empty() {
                found
            } else {
                found.join(rest)
            });
        }
    }
    text(path)
}

pub fn parent_of(path: &str) -> String {
    if cfg!(windows) {
        let parent = Path::new(path).parent().unwrap_or(Path::new(path));
        return parent.to_string_lossy().into_owned();
    }
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        None if path.starts_with('/') => "/".into(),
        None => ".".into(),
        Some(0) => "/".into(),
        Some(end) => trimmed[..end].into(),
    }
}

pub fn all_in(folder: &str) -> String {
    text(normalize(Path::new(&system_path(folder))).join("*"))
}

pub fn glob_in(folder: &str) -> String {
    let pattern = text(normalize(Path::new(folder)).join("*"));
    if cfg!(windows) {
        pattern
    } else {
        slashed(&pattern)
    }
}

impl Folder<'_> {
    fn holds(directory: &str, worktree: &str, path: &str) -> bool {
        contains(directory, path) || (worktree != "/" && contains(worktree, path))
    }

    pub fn has(&self, path: &str) -> bool {
        Self::holds(self.directory, self.worktree, path)
    }

    pub fn outside(&self, target: &str, directory: bool) -> Option<(String, String)> {
        let written = system_path(target);
        let found = real(&written);
        let worktree = match self.worktree {
            "/" => "/".to_owned(),
            worktree => real(worktree),
        };
        if Self::holds(&real(self.directory), &worktree, &found) {
            return None;
        }
        let file = if self.has(&written) { found } else { written };
        let parent = if directory {
            file.clone()
        } else {
            parent_of(&file)
        };
        Some((file, parent))
    }

    pub fn title(&self, file: &str) -> String {
        relative(self.worktree, file)
    }
}
