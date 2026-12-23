use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};

use serde_json::Value;

use crate::planner::store::{canonical, normalize, resolve_directory};
use crate::workspace::INSTRUCTIONS;

const DELEGATE: &str = "DELEGATE.md";
const MANIFEST: &str = ".tenon/workspace.json";
const LINKS: &str = "workspace-links.json";
const READ_LIMIT: u64 = 256 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct File {
    pub path: String,
    pub content: String,
}

pub struct Lookup<'a> {
    pub directory: &'a str,
    pub project: &'a str,
    pub config: &'a Path,
    pub data: &'a Path,
    pub delegate: bool,
    pub project_files: bool,
}

struct Workspace {
    root: PathBuf,
    base: PathBuf,
    search: Vec<PathBuf>,
}

fn resolve(path: &Path) -> io::Result<PathBuf> {
    resolve_directory(&path.to_string_lossy())
}

fn absolute(path: &str) -> io::Result<PathBuf> {
    Ok(normalize(&std::path::absolute(path)?))
}

fn within(parent: &Path, child: &Path) -> bool {
    child.strip_prefix(parent).is_ok_and(|rest| {
        let first = rest.components().next();
        !matches!(first, Some(Component::Normal(name)) if name.to_string_lossy().starts_with(".."))
    })
}

fn same(left: &Path, right: &Path) -> bool {
    let folded = |path: &Path| path.to_string_lossy().to_lowercase();
    left == right || (cfg!(windows) && folded(left) == folded(right))
}

fn decode(bytes: &[u8]) -> String {
    let text = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    String::from_utf8_lossy(text).into_owned()
}

fn linked_workspace(start: &Path, data: &Path) -> Option<Workspace> {
    let index: Value = serde_json::from_str(&decode(&fs::read(data.join(LINKS)).ok()?)).ok()?;
    let mut found: Option<(usize, PathBuf, &str)> = None;
    for (key, root) in index.as_object()? {
        let (Some(root), Ok(folder)) = (root.as_str(), absolute(key)) else {
            continue;
        };
        let length = key.encode_utf16().count();
        let longer = found.as_ref().is_none_or(|(longest, ..)| length > *longest);
        let base = start.ancestors().find(|parent| same(parent, &folder));
        if let Some(base) = base.filter(|base| longer && within(base, start)) {
            found = Some((length, base.to_path_buf(), root));
        }
    }
    let (_, base, root) = found?;
    let search = start
        .ancestors()
        .take_while(|folder| folder.starts_with(&base))
        .map(Path::to_path_buf)
        .collect();
    Some(Workspace {
        root: absolute(root).ok()?,
        base,
        search,
    })
}

fn workspace(start: &Path, data: &Path) -> Option<Workspace> {
    let own = start
        .ancestors()
        .position(|folder| folder.join(MANIFEST).is_file());
    let Some(depth) = own else {
        return linked_workspace(start, data);
    };
    let root = start.ancestors().nth(depth)?.to_path_buf();
    Some(Workspace {
        base: root.clone(),
        root,
        search: start
            .ancestors()
            .take(depth)
            .map(Path::to_path_buf)
            .collect(),
    })
}

fn contained(file: &Path, base: &Path) -> bool {
    file.is_file()
        && matches!((canonical(file), canonical(base)), (Ok(file), Ok(base)) if file.starts_with(&base))
}

fn workspace_file(found: &Workspace) -> Option<PathBuf> {
    let own = found
        .search
        .iter()
        .map(|folder| folder.join(INSTRUCTIONS))
        .find(|file| contained(file, &found.base));
    own.or_else(|| Some(found.root.join(INSTRUCTIONS)).filter(|file| contained(file, &found.root)))
}

pub fn workspace_files(directory: &str, data: &Path) -> Option<Vec<PathBuf>> {
    let found = workspace(&absolute(directory).ok()?, data)?;
    Some(workspace_file(&found).into_iter().collect())
}

fn discover(lookup: &Lookup) -> io::Result<Vec<PathBuf>> {
    if !lookup.project_files {
        return Ok(Vec::new());
    }
    let start = resolve_directory(lookup.directory)?;
    let stop = resolve_directory(lookup.project)?;
    if let Some(found) = workspace(&start, lookup.data) {
        return workspace_file(&found)
            .iter()
            .map(|file| resolve(file))
            .collect();
    }
    let mut files = Vec::new();
    for folder in start
        .ancestors()
        .take_while(|folder| folder.starts_with(&stop))
    {
        let file = folder.join(INSTRUCTIONS);
        if file.try_exists()? {
            files.push(resolve(&file)?);
        }
    }
    files.retain(|file| file.starts_with(&stop));
    Ok(files)
}

fn for_delegate(file: &Path) -> io::Result<PathBuf> {
    let Some(folder) = file.parent() else {
        return Ok(file.to_path_buf());
    };
    let candidate = folder.join(DELEGATE);
    if fs::metadata(&candidate).is_err() {
        return Ok(file.to_path_buf());
    }
    let resolved = resolve(&candidate)?;
    let inside = resolved.starts_with(folder);
    Ok(if inside { resolved } else { file.to_path_buf() })
}

fn read(path: &Path) -> io::Result<Option<File>> {
    if fs::metadata(path).is_ok_and(|meta| meta.len() > READ_LIMIT) {
        return Ok(None);
    }
    match fs::read(path) {
        Ok(bytes) => Ok(Some(File {
            path: path.to_string_lossy().into_owned(),
            content: decode(&bytes),
        })),
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::NotFound | ErrorKind::PermissionDenied
            ) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

fn find(lookup: &Lookup) -> io::Result<Option<Vec<File>>> {
    let discovered = discover(lookup)?;
    let mut paths = vec![resolve(&lookup.config.join(INSTRUCTIONS))?];
    for path in &discovered {
        if !paths.contains(path) {
            paths.push(path.clone());
        }
    }
    let mut files = Vec::new();
    for path in paths {
        let target = if lookup.delegate {
            for_delegate(&path)?
        } else {
            path.clone()
        };
        match read(&target)? {
            Some(file) => files.push(file),
            None if discovered.contains(&path) => return Ok(None),
            None => {}
        }
    }
    Ok(Some(files))
}

pub fn load(lookup: &Lookup) -> Option<Vec<File>> {
    find(lookup).ok().flatten()
}
