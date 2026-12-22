use std::fs;
use std::path::{Path, PathBuf};

use super::vault_files::{self, Kind};
use super::vault_index::{is_page_path, markdown_files};
use super::vault_open::{folder_name, unique_folder};
use super::vault_pages::{project_folders, text_of, text_units, units};
use crate::frontmatter;
use crate::json::write_string;
use crate::planner::card;
use crate::planner::store::{canonical, io, resolve_in_location, StoreError};
use crate::yaml::value::{Node, Value};

const NOTE_LIMIT: u64 = 5 * 1024 * 1024;
const CARD_LIMIT: u64 = 1024 * 1024;

pub struct Vault<'a> {
    pub root: &'a Path,
    pub folder: &'a str,
    pub directory: &'a Path,
}

pub struct Migrated {
    pub moved: usize,
    pub backup: Option<String>,
    pub warnings: Vec<(String, &'static str)>,
    pub created_project: bool,
}

pub enum MigrateError {
    Store(StoreError),
    Exists(String),
    Outside,
}

impl From<StoreError> for MigrateError {
    fn from(error: StoreError) -> Self {
        MigrateError::Store(error)
    }
}

struct Note {
    source: String,
    target: PathBuf,
    bytes: Vec<u8>,
    destination: String,
}

fn nocase() -> bool {
    cfg!(any(windows, target_os = "macos"))
}

fn same(name: &str, literal: &str) -> bool {
    if nocase() {
        name.eq_ignore_ascii_case(literal)
    } else {
        name == literal
    }
}

fn is_project_id(name: &str) -> bool {
    name.len() > 8
        && name.is_char_boundary(8)
        && name[..8].eq_ignore_ascii_case("project_")
        && name[8..].bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn children(directory: &Path, wanted: impl Fn(&str) -> bool) -> Vec<String> {
    let mut names: Vec<String> = vault_files::entries(directory)
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| !entry.name.starts_with('.') || entry.name == ".tenon")
        .filter(|entry| wanted(&entry.name))
        .filter(|entry| {
            matches!(entry.kind, Kind::Directory)
                || (matches!(entry.kind, Kind::Symlink) && directory.join(&entry.name).is_dir())
        })
        .map(|entry| entry.name)
        .collect();
    names.sort();
    names
}

fn notes_under(location: &Path, prefix: &str, out: &mut Vec<String>) {
    for notes in children(&location.join(prefix), |name| same(name, "notes")) {
        let relative = if prefix.is_empty() {
            notes.clone()
        } else {
            format!("{prefix}/{notes}")
        };
        let mut found: Vec<String> = markdown_files(&location.join(&relative))
            .iter()
            .map(|file| format!("{relative}/{}", String::from_utf16_lossy(file)))
            .collect();
        found.sort();
        out.extend(found);
    }
}

pub fn sources(location: &Path) -> Vec<String> {
    let mut out = Vec::new();
    notes_under(location, "", &mut out);
    for tenon in children(location, |name| same(name, ".tenon")) {
        for projects in children(&location.join(&tenon), |name| same(name, "projects")) {
            let base = format!("{tenon}/{projects}");
            for project in children(&location.join(&base), |name| {
                name.len() >= 8 && same(&name[..name.floor_char_boundary(8)], "project_")
            }) {
                notes_under(location, &format!("{base}/{project}"), &mut out);
            }
        }
    }
    for projects in children(location, |name| same(name, "projects")) {
        for project in children(&location.join(&projects), |name| {
            name.len() >= 8 && same(&name[..name.floor_char_boundary(8)], "project_")
        }) {
            notes_under(location, &format!("{projects}/{project}"), &mut out);
        }
    }
    out
}

fn tag(error: &StoreError) -> &'static str {
    match error {
        StoreError::Path(_) => "LocationMutation.PathError",
        StoreError::Invalid(_) => "KnowledgeVault.InvalidError",
        StoreError::Conflict(_) => "KnowledgeVault.ConflictError",
        StoreError::Missing => "KnowledgeVault.NotFoundError",
        StoreError::Io(..) => "PlatformError",
    }
}

fn card_tag(error: &StoreError) -> &'static str {
    match error {
        StoreError::Invalid(_) => "BrainProject.InvalidError",
        other => tag(other),
    }
}

fn card_path(location: &Path, id: &str) -> String {
    let managed = format!(".tenon/projects/{id}/project.md");
    let legacy = format!("projects/{id}/project.md");
    [managed, legacy]
        .into_iter()
        .find(|candidate| fs::metadata(location.join(candidate)).is_ok())
        .unwrap_or_else(|| format!("projects/{id}.md"))
}

fn project_name(location: &Path, id: &str) -> Result<String, &'static str> {
    if !is_project_id(id) {
        return Err("BrainProject.InvalidError");
    }
    let path = card_path(location, id);
    let target = resolve_in_location(location, &path).map_err(|error| card_tag(&error))?;
    let bytes = vault_files::read_capped(&target, CARD_LIMIT)
        .map_err(|error| card_tag(&error))?
        .ok_or("BrainProject.NotFoundError")?;
    let decoded = card::decode(&String::from_utf8_lossy(&bytes), &path)
        .map_err(|_| "BrainProject.InvalidError")?;
    if text_of(&decoded.card.id) != id {
        return Err("BrainProject.NotFoundError");
    }
    Ok(text_of(&decoded.card.name))
}

fn path_project(source: &str) -> Option<String> {
    let lower = source.to_ascii_lowercase();
    let rest = lower.strip_prefix(".tenon/").unwrap_or(&lower);
    let offset = lower.len() - rest.len();
    let rest = rest.strip_prefix("projects/")?;
    let start = offset + "projects/".len();
    let end = start + rest.find('/')?;
    let id = &source[start..end];
    (is_project_id(id) && lower[end..].starts_with("/notes/")).then(|| id.to_string())
}

fn front_matter_ids(bytes: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(bytes);
    let source: Vec<u16> = text.encode_utf16().collect();
    let Ok(loaded) = frontmatter::load(&source) else {
        return Vec::new();
    };
    let Value::Node(_) = loaded.data else {
        return Vec::new();
    };
    let entries = loaded.graph.entries(&loaded.data);
    let Some((_, value)) = entries
        .iter()
        .rev()
        .find(|(key, _)| text_units(key) == units("project_ids"))
    else {
        return Vec::new();
    };
    let Some(Node::Array(items)) = loaded.graph.node(value) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| match item {
            Value::String(text) => Some(text_of(&text_units(text))),
            _ => None,
        })
        .filter(|id| is_project_id(id))
        .collect()
}

fn migrated_project(location: &Path, source: &str, bytes: &[u8]) -> Option<String> {
    path_project(source).or_else(|| {
        front_matter_ids(bytes)
            .into_iter()
            .find(|id| project_name(location, id).is_ok())
    })
}

fn project_json(id: &str, name: &str) -> String {
    let mut out = b"{\n  \"version\": 1,\n  \"id\": ".to_vec();
    write_string(&mut out, id);
    out.extend_from_slice(b",\n  \"name\": ");
    write_string(&mut out, name);
    out.extend_from_slice(b"\n}\n");
    String::from_utf8(out).unwrap_or_default()
}

fn ensure_project_folder(
    location: &Path,
    vault: &Vault,
    id: &str,
    created: &mut bool,
) -> Result<String, &'static str> {
    if let Some((_, folder)) = project_folders(vault.directory)
        .found
        .into_iter()
        .find(|(known, _)| known == id)
    {
        return Ok(folder);
    }
    let name = project_name(location, id)?;
    let scan = project_folders(vault.directory);
    if let Some((_, folder)) = scan.found.into_iter().find(|(known, _)| known == id) {
        return Ok(folder);
    }
    if !scan.unreadable.is_empty() {
        return Err("KnowledgeVault.InvalidError");
    }
    let taken: Vec<String> = vault_files::entries(vault.directory)
        .unwrap_or_default()
        .into_iter()
        .map(|entry| entry.name)
        .collect();
    let folder = unique_folder(&folder_name(&name), &taken);
    let file = vault.directory.join(&folder).join("project.json");
    match vault_files::create(&file, project_json(id, &name).as_bytes()) {
        Ok(true) => {
            *created = true;
            Ok(folder)
        }
        Ok(false) => Err("FileMutation.TargetExistsError"),
        Err(error) => Err(tag(&error)),
    }
}

fn note_relative(source: &str) -> Option<&str> {
    if let Some(rest) = source.strip_prefix("notes/") {
        return Some(rest);
    }
    let mut parts = source.split("/notes/");
    parts.next();
    parts.next()
}

fn prepare(
    location: &Path,
    vault: &Vault,
    source: &str,
    created: &mut bool,
) -> Result<Option<Note>, &'static str> {
    let target = resolve_in_location(location, source).map_err(|error| tag(&error))?;
    let Some(bytes) = vault_files::read_small(&target, NOTE_LIMIT).map_err(|error| tag(&error))?
    else {
        return Ok(None);
    };
    let project = match migrated_project(location, source, &bytes) {
        Some(id) => Some(ensure_project_folder(location, vault, &id, created)?),
        None => None,
    };
    let relative = note_relative(source).unwrap_or("undefined");
    let destination = match project {
        Some(project) => format!("{project}/{relative}"),
        None => relative.to_string(),
    };
    if !is_page_path(&units(&destination)) {
        return Err("KnowledgeVault.InvalidError");
    }
    Ok(Some(Note {
        source: source.to_string(),
        target,
        bytes,
        destination,
    }))
}

fn copy_into(vault: &Vault, destination: &str, bytes: &[u8]) -> Result<(), StoreError> {
    let stem = &destination[..destination.len() - 3];
    for index in 1.. {
        let candidate = match index {
            1 => destination.to_string(),
            2 => format!("{stem} (migrated).md"),
            _ => format!("{stem} (migrated {}).md", index - 1),
        };
        let target = vault_files::resolve(vault.directory, &candidate)?;
        match vault_files::read_small(&target, NOTE_LIMIT)? {
            Some(existing) if existing == bytes => return Ok(()),
            Some(_) => continue,
            None => {}
        }
        if vault_files::create(&target, bytes)? {
            return Ok(());
        }
    }
    Ok(())
}

fn resolve_under(base: &Path, relative: &str) -> Result<PathBuf, MigrateError> {
    let absolute = relative
        .split('/')
        .fold(base.to_path_buf(), |path, part| path.join(part));
    let mut anchor = absolute.clone();
    while anchor != base && fs::symlink_metadata(&anchor).is_err() {
        match anchor.parent() {
            Some(parent) if parent != anchor => anchor = parent.to_path_buf(),
            _ => break,
        }
    }
    let real = canonical(&anchor).map_err(|_| MigrateError::Outside)?;
    if !real.starts_with(base) {
        return Err(MigrateError::Outside);
    }
    let rest = absolute.strip_prefix(&anchor).unwrap_or(Path::new(""));
    Ok(real.join(rest))
}

fn parents(file: &str) -> Vec<String> {
    let segments: Vec<&str> = file.split('/').collect();
    let segments = &segments[..segments.len() - 1];
    let stop = segments.iter().position(|segment| *segment == "notes");
    (0..segments.len())
        .filter(|index| match stop {
            Some(stop) => *index >= stop,
            None => true,
        })
        .map(|index| segments[..=index].join("/"))
        .collect()
}

pub fn migrate(location: &Path, vault: &Vault, stamp: &str) -> Result<Migrated, MigrateError> {
    let mut warnings = Vec::new();
    let mut created_project = false;
    let mut notes = Vec::new();
    for source in sources(location) {
        match prepare(location, vault, &source, &mut created_project) {
            Ok(Some(note)) => notes.push(note),
            Ok(None) => {}
            Err(tag) => warnings.push((source, tag)),
        }
    }
    if notes.is_empty() {
        return Ok(Migrated {
            moved: 0,
            backup: None,
            warnings,
            created_project,
        });
    }
    for note in &notes {
        copy_into(vault, &note.destination, &note.bytes)?;
    }
    let backup = format!(".backups/{stamp}");
    let root = canonical(vault.root).map_err(io("realPath"))?;
    for note in &notes {
        let target = resolve_under(&root, &format!("{backup}/{}/{}", vault.folder, note.source))?;
        if !vault_files::create(&target, &note.bytes)? {
            return Err(MigrateError::Exists(target.to_string_lossy().into_owned()));
        }
    }
    for note in &notes {
        vault_files::remove(&note.target)?;
    }
    let mut folders: Vec<String> = Vec::new();
    for folder in notes.iter().flat_map(|note| parents(&note.source)) {
        if !folders.contains(&folder) {
            folders.push(folder);
        }
    }
    folders.sort_by_key(|folder| std::cmp::Reverse(folder.len()));
    for folder in folders {
        let path = folder
            .split('/')
            .fold(location.to_path_buf(), |path, part| path.join(part));
        let _ = fs::remove_dir(path);
    }
    Ok(Migrated {
        moved: notes.len(),
        backup: Some(backup),
        warnings,
        created_project,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_projects_and_folders_like_the_old_rules() {
        assert_eq!(
            path_project(".tenon/projects/project_01AB/notes/a.md").as_deref(),
            Some("project_01AB")
        );
        assert_eq!(
            path_project("Projects/PROJECT_x/notes/a.md").as_deref(),
            Some("PROJECT_x")
        );
        assert_eq!(path_project("notes/a.md"), None);
        assert_eq!(note_relative("projects/p/notes/a/notes/b.md"), Some("a"));
        assert_eq!(note_relative("notes/a/b.md"), Some("a/b.md"));
        assert_eq!(
            parents(".tenon/projects/p/notes/a/b.md"),
            vec![".tenon/projects/p/notes", ".tenon/projects/p/notes/a"]
        );
    }
}
