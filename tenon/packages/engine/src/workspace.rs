use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use serde_json::{json, Value};

use crate::collate;
use crate::planner::store::{canonical, io, StoreError};

const MANIFEST: &str = ".tenon/workspace.json";
const MANIFEST_LIMIT: u64 = 1024 * 1024;

#[derive(PartialEq, Eq, Clone, Copy)]
enum Kind {
    Directory,
    File,
    Other,
}

fn entries(directory: &Path) -> Vec<(String, Kind)> {
    let Ok(read) = fs::read_dir(directory) else {
        return Vec::new();
    };
    read.filter_map(Result::ok)
        .map(|entry| {
            let kind = match entry.file_type() {
                Ok(kind) if kind.is_dir() => Kind::Directory,
                Ok(kind) if kind.is_file() => Kind::File,
                _ => Kind::Other,
            };
            (entry.file_name().to_string_lossy().into_owned(), kind)
        })
        .collect()
}

fn is_project_id(name: &str) -> bool {
    name.len() > 8
        && name.is_char_boundary(8)
        && name[..8].eq_ignore_ascii_case("project_")
        && name[8..].bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn is_worktree(items: &[(String, Kind)]) -> bool {
    items
        .iter()
        .any(|(name, kind)| name == ".git" && *kind == Kind::File)
}

fn is_working_copy(folder: &Path) -> bool {
    let items = entries(folder);
    if is_worktree(&items) {
        return true;
    }
    let folders: Vec<&String> = items
        .iter()
        .filter(|(name, kind)| *kind == Kind::Directory && !name.starts_with('.'))
        .map(|(name, _)| name)
        .collect();
    !folders.is_empty()
        && folders
            .iter()
            .all(|name| is_worktree(&entries(&folder.join(name))))
}

pub fn project_folders(root: &Path) -> Vec<String> {
    let mut found: Vec<String> = entries(root)
        .into_iter()
        .filter(|(name, kind)| *kind == Kind::Directory && name.to_lowercase() == "projects")
        .flat_map(|(parent, _)| {
            entries(&root.join(&parent))
                .into_iter()
                .filter(|(name, kind)| {
                    *kind == Kind::Directory && !name.starts_with('.') && !is_project_id(name)
                })
                .filter(|(name, _)| !is_working_copy(&root.join(&parent).join(name)))
                .map(|(name, _)| format!("{parent}/{name}"))
                .collect::<Vec<_>>()
        })
        .collect();
    found.sort_by(|left, right| collate::compare_str(left, right));
    found
}

pub fn read_manifest(root: &Path) -> Result<Value, &'static str> {
    let file = root.join(MANIFEST);
    let unreadable = "manifest_unreadable";
    let missing = json!({ "exists": false, "value": { "version": 1, "linkedFolders": [] } });
    let meta = match fs::metadata(&file) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(missing),
        Err(_) => return Err(unreadable),
    };
    if !meta.is_file() || meta.len() > MANIFEST_LIMIT {
        return Err(unreadable);
    }
    let bytes = match fs::read(&file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(missing),
        Err(_) => return Err(unreadable),
    };
    let text = String::from_utf8_lossy(&bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let value = decode_manifest(text).ok_or("invalid_manifest")?;
    Ok(json!({ "exists": true, "value": value }))
}

fn strings(value: &Value) -> Option<Vec<Value>> {
    let items = value.as_array()?;
    items.iter().all(Value::is_string).then(|| items.clone())
}

fn decode_manifest(text: &str) -> Option<Value> {
    let parsed: Value = serde_json::from_str(text).ok()?;
    let object = parsed.as_object()?;
    if object.get("version").and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    let mut out = serde_json::Map::new();
    out.insert("version".into(), json!(1));
    out.insert(
        "linkedFolders".into(),
        Value::Array(strings(object.get("linkedFolders")?)?),
    );
    if let Some(ignored) = object.get("ignoredFolders") {
        out.insert("ignoredFolders".into(), Value::Array(strings(ignored)?));
    }
    Some(Value::Object(out))
}

pub const INSTRUCTIONS: &str = "AGENTS.md";
const INSTRUCTIONS_READ_LIMIT: u64 = 256 * 1024;

pub enum Instructions {
    Missing,
    Found(String),
    Refused(&'static str),
}

pub fn read_instructions(root: &Path) -> Result<Instructions, StoreError> {
    let real = match canonical(&root.join(INSTRUCTIONS)) {
        Ok(real) => real,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Instructions::Missing),
        Err(error) => return Err(io("realPath")(error)),
    };
    let root = canonical(root).map_err(io("realPath"))?;
    if !real.starts_with(&root) {
        return Ok(Instructions::Refused("outside_workspace"));
    }
    if fs::metadata(&real).map_err(io("stat"))?.len() > INSTRUCTIONS_READ_LIMIT {
        return Ok(Instructions::Refused("too_large"));
    }
    let bytes = match fs::read(&real) {
        Ok(bytes) => bytes,
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::NotFound | ErrorKind::PermissionDenied
            ) =>
        {
            return Ok(Instructions::Missing)
        }
        Err(error) => return Err(io("readFile")(error)),
    };
    let text = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    Ok(Instructions::Found(
        String::from_utf8_lossy(text).into_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_manifests_like_the_schema() {
        let decoded = |text: &str| decode_manifest(text).map(|value| value.to_string());
        assert_eq!(
            decoded(r#"{"extra":1,"ignoredFolders":["b"],"linkedFolders":["a"],"version":1.0}"#)
                .as_deref(),
            Some(r#"{"version":1,"linkedFolders":["a"],"ignoredFolders":["b"]}"#)
        );
        assert_eq!(
            decoded(r#"{"version":1,"linkedFolders":[]}"#).as_deref(),
            Some(r#"{"version":1,"linkedFolders":[]}"#)
        );
        for bad in [
            r#"{"version":2,"linkedFolders":[]}"#,
            r#"{"version":"1","linkedFolders":[]}"#,
            r#"{"version":1}"#,
            r#"{"version":1,"linkedFolders":[1]}"#,
            r#"{"version":1,"linkedFolders":[],"ignoredFolders":null}"#,
            r#"[1]"#,
            "nope",
        ] {
            assert_eq!(decoded(bad), None, "{bad}");
        }
    }

    #[test]
    fn recognises_project_ids() {
        assert!(is_project_id("project_01ABC"));
        assert!(is_project_id("PROJECT_x9"));
        assert!(!is_project_id("project_"));
        assert!(!is_project_id("project_a-b"));
        assert!(!is_project_id("projécts"));
    }

    #[test]
    fn reads_instructions_inside_the_workspace() {
        let root = std::env::temp_dir().join(format!("tenon-instructions-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        assert!(matches!(
            read_instructions(&root),
            Ok(Instructions::Missing)
        ));
        fs::write(root.join(INSTRUCTIONS), b"\xEF\xBB\xBFhi \xFF").unwrap();
        assert!(
            matches!(read_instructions(&root), Ok(Instructions::Found(text)) if text == "hi \u{FFFD}")
        );
        fs::write(root.join(INSTRUCTIONS), vec![b'a'; 256 * 1024 + 1]).unwrap();
        assert!(matches!(
            read_instructions(&root),
            Ok(Instructions::Refused("too_large"))
        ));
        fs::remove_dir_all(&root).unwrap();
    }
}
