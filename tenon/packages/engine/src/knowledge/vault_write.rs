use std::path::Path;

use serde_json::{Map, Value};

use super::vault_pages::{self, Effects, Move, Page, Target, Write};
use super::vault_project;
use super::vault_read::{checked, folder, timeline_text};
use crate::planner::store::StoreError;

const REJECTED: StoreError = StoreError::Invalid("payload");

pub struct Written {
    pub json: String,
    pub warnings: Vec<(&'static str, String, String)>,
}

fn record(payload: &str) -> Result<Map<String, Value>, StoreError> {
    match serde_json::from_str(payload) {
        Ok(Value::Object(record)) => Ok(record),
        _ => Err(REJECTED),
    }
}

fn text<'a>(record: &'a Map<String, Value>, name: &str) -> Result<Option<&'a str>, StoreError> {
    match record.get(name) {
        None => Ok(None),
        Some(value) => value.as_str().map(Some).ok_or(REJECTED),
    }
}

fn required<'a>(record: &'a Map<String, Value>, name: &str) -> Result<&'a str, StoreError> {
    text(record, name)?.ok_or(REJECTED)
}

fn owned_folder(directory: &Path, project: &str) -> Result<String, StoreError> {
    folder(directory, project).ok_or(StoreError::Missing)
}

fn scalar(value: &Value) -> Result<Value, StoreError> {
    match value {
        Value::Number(number)
            if number
                .as_f64()
                .is_some_and(|n| n == 0.0 && n.is_sign_negative()) =>
        {
            Ok(Value::from(vec!["n", "-0"]))
        }
        Value::Array(_) | Value::Object(_) => Err(REJECTED),
        _ => Ok(value.clone()),
    }
}

fn properties(value: &Value) -> Result<String, StoreError> {
    let entries = value.as_object().ok_or(REJECTED)?;
    let mut root = vec![Value::from("o")];
    let mut lists = Vec::new();
    for (key, value) in entries {
        if key == "__proto__" {
            return Err(REJECTED);
        }
        root.push(Value::from(key.as_str()));
        if let Value::Array(items) = value {
            let mut list = vec![Value::from("a")];
            for item in items {
                list.push(scalar(item)?);
            }
            lists.push(Value::Array(list));
            root.push(Value::from(vec![lists.len()]));
        } else {
            root.push(scalar(value)?);
        }
    }
    let mut out = vec![Value::from(vec![0]), Value::Array(root)];
    out.append(&mut lists);
    Ok(Value::Array(out).to_string())
}

fn written(json: String, effects: Effects) -> Written {
    Written {
        json,
        warnings: effects.warnings,
    }
}

fn page_text(page: &Page) -> Result<String, StoreError> {
    vault_pages::page_json(page)
}

pub fn page(directory: &Path, path: &str, payload: &str, id: &str) -> Result<Written, StoreError> {
    let record = record(payload)?;
    let body = required(&record, "body")?;
    let title = text(&record, "title")?;
    let project = text(&record, "projectId")?;
    let expected = text(&record, "expectedRevision")?;
    let properties = record.get("properties").map(properties).transpose()?;
    let create = match record.get("create") {
        None => false,
        Some(value) => value.as_bool().ok_or(REJECTED)?,
    };
    let relative = checked(path)?;
    let folder = project
        .map(|project| owned_folder(directory, project))
        .transpose()?;
    let write = Write {
        body,
        title,
        properties: properties.as_deref(),
        expected,
        create,
        folder: folder.as_deref(),
        id,
    };
    let mut effects = Effects::default();
    let page = vault_pages::write_page(directory, relative, write, &mut effects)?;
    Ok(written(page_text(&page)?, effects))
}

pub fn remove(directory: &Path, path: &str, expected: &str) -> Result<Written, StoreError> {
    let mut effects = Effects::default();
    vault_pages::remove_page(directory, checked(path)?, expected, &mut effects)?;
    Ok(written("{\"removed\":true}".into(), effects))
}

pub fn relocate(directory: &Path, payload: &str) -> Result<Written, StoreError> {
    let record = record(payload)?;
    let path = checked(required(&record, "path")?)?;
    let expected = required(&record, "expectedRevision")?;
    let title = text(&record, "title")?;
    let root = matches!(record.get("projectId"), Some(Value::Null));
    let folder = match text(&record, "projectId") {
        _ if root => None,
        project => project?
            .map(|project| owned_folder(directory, project))
            .transpose()?,
    };
    let target = match &folder {
        Some(folder) => Target::Folder(folder),
        None if root => Target::Root,
        None => Target::Same,
    };
    let input = Move {
        expected,
        title,
        target,
    };
    let mut effects = Effects::default();
    let (page, updated) = vault_pages::move_page(directory, path, input, &mut effects)?;
    let json = format!(
        "{{\"page\":{},\"updatedLinks\":{updated}}}",
        page_text(&page)?
    );
    Ok(written(json, effects))
}

pub fn timeline(directory: &Path, project: &str, payload: &str) -> Result<Written, StoreError> {
    let record = record(payload)?;
    let expected = text(&record, "expectedRevision")?;
    let items = record.get("items").ok_or(REJECTED)?.to_string();
    let items = vault_project::parse_items(&items)
        .and_then(vault_project::clean)
        .ok_or(REJECTED)?;
    let folder = owned_folder(directory, project)?;
    let saved = vault_project::write_timeline(directory, &folder, &items, expected)?;
    let mut effects = Effects::default();
    for (found, message) in [
        (saved.damaged, "Unreadable vault timeline"),
        (saved.kept_aside, "Kept a damaged vault timeline aside"),
    ] {
        if found {
            effects
                .warnings
                .push((message, folder.clone(), String::new()));
        }
    }
    let json = timeline_text(project, &saved.revision, &items);
    Ok(written(json.ok_or(REJECTED)?, effects))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encoded(json: &str) -> Option<String> {
        properties(&serde_json::from_str(json).unwrap()).ok()
    }

    #[test]
    fn encodes_properties_like_the_server() {
        assert_eq!(
            encoded(r#"{"b":1.50,"a":["x",-0.0,null],"c":true,"d":[]}"#).unwrap(),
            r#"[[0],["o","b",1.5,"a",[1],"c",true,"d",[2]],["a","x",["n","-0"],null],["a"]]"#
        );
        assert!(encoded(r#"{"a":{"b":1}}"#).is_none());
        assert!(encoded(r#"{"a":[[1]]}"#).is_none());
        assert!(encoded(r#"{"__proto__":1}"#).is_none());
        assert!(encoded("[]").is_none());
    }

    #[test]
    fn saves_moves_and_removes_a_page() {
        let base = std::env::temp_dir().join(format!("tenon-vault-write-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let base = std::fs::canonicalize(&base).unwrap();
        let revision = |json: &str| {
            let value: Value = serde_json::from_str(json).unwrap();
            let page = value.get("page").unwrap_or(&value);
            page["revision"].as_str().unwrap().to_string()
        };
        let made = page(
            &base,
            "A.md",
            r#"{"body":"one","create":true,"properties":{"k":2}}"#,
            "X",
        )
        .unwrap();
        assert!(
            made.json.contains(r#""properties":{"k":2}"#),
            "{}",
            made.json
        );
        assert!(page(&base, "A.md", r#"{"body":"one","create":true}"#, "Y").is_err());
        assert!(page(&base, "A.md", r#"{"body":"one","title":null}"#, "").is_err());
        assert!(page(&base, "A.md", r#"["one"]"#, "").is_err());
        assert!(page(
            &base,
            "A.md",
            r#"{"body":"two","expectedRevision":"old"}"#,
            ""
        )
        .is_err());
        let saved = page(
            &base,
            "A.md",
            &format!(
                r#"{{"body":"two","expectedRevision":"{}"}}"#,
                revision(&made.json)
            ),
            "",
        )
        .unwrap();
        page(&base, "B.md", r#"{"body":"See [[A]]","create":true}"#, "Z").unwrap();
        let moved = relocate(
            &base,
            &format!(
                r#"{{"path":"A.md","title":"C","expectedRevision":"{}"}}"#,
                revision(&saved.json)
            ),
        )
        .unwrap();
        assert!(
            moved.json.ends_with(r#","updatedLinks":1}"#),
            "{}",
            moved.json
        );
        assert!(remove(&base, "C.md", "old").is_err());
        assert_eq!(
            remove(&base, "C.md", &revision(&moved.json)).unwrap().json,
            r#"{"removed":true}"#
        );
        assert!(!base.join("C.md").exists());
        assert!(matches!(
            timeline(&base, "project_A1", r#"{"items":[]}"#),
            Err(StoreError::Missing)
        ));
        std::fs::remove_dir_all(&base).unwrap();
    }
}
