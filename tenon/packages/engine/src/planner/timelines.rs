use std::collections::HashMap;
use std::path::Path;

use serde_json::Value;

use super::calendar;
use super::cards::{Cards, Found};
use super::store::{self, Notes, StoreError};
use crate::knowledge::vault_files;

const MANAGED: &str = ".tenon/projects/";

pub struct Skipped {
    pub path: String,
    pub error: Option<&'static str>,
}

pub struct Synced {
    pub notes: Notes,
    pub skipped: Vec<Skipped>,
    pub failure: Option<StoreError>,
}

struct Project {
    id: String,
    folder: String,
}

fn segment_id(segment: &str) -> bool {
    segment.len() > 8
        && segment.is_char_boundary(8)
        && segment[..8].eq_ignore_ascii_case("project_")
}

pub fn path_id(path: &str) -> Option<&str> {
    let mut segments = path.rsplit('/');
    let last = segments.next()?;
    if last.eq_ignore_ascii_case("project.md") {
        if let Some(parent) = segments.next().filter(|parent| segment_id(parent)) {
            return Some(parent);
        }
    }
    let cut = last.len().checked_sub(3)?;
    let named = last.is_char_boundary(cut) && last[cut..].eq_ignore_ascii_case(".md");
    (named && segment_id(&last[..cut])).then(|| &last[..cut])
}

pub(crate) fn rank(path: &str) -> u8 {
    if path.starts_with(MANAGED) {
        2
    } else if path.ends_with("/project.md") {
        1
    } else {
        0
    }
}

fn projects(directory: &Path, skipped: &mut Vec<Skipped>) -> Vec<Project> {
    let Ok(found) = Cards::default().scan(directory) else {
        return Vec::new();
    };
    let mut cards = Vec::new();
    for (path, card) in found {
        let info = match card {
            Found::Fresh { info: Ok(info), .. } => info,
            Found::Fresh {
                info: Err(error), ..
            }
            | Found::Skipped(error) => {
                skipped.push(Skipped {
                    path,
                    error: Some(error),
                });
                continue;
            }
            Found::Cached(_) => continue,
        };
        let Ok(Value::Object(info)) = serde_json::from_str::<Value>(&info) else {
            continue;
        };
        let id = info
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if path_id(&path) != Some(id.as_str()) {
            skipped.push(Skipped { path, error: None });
            continue;
        }
        let folder = info
            .get("folder")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        cards.push((rank(&path), Project { id, folder }));
    }
    cards.sort_by_key(|(rank, _)| *rank);
    let mut order = Vec::new();
    let mut by_id: HashMap<String, Project> = HashMap::new();
    for (_, project) in cards {
        if !by_id.contains_key(&project.id) {
            order.push(project.id.clone());
        }
        by_id.insert(project.id.clone(), project);
    }
    order
        .into_iter()
        .filter_map(|id| by_id.remove(&id))
        .collect()
}

fn unchanged(current: &[u8], parsed: &calendar::Parsed, id: &str) -> bool {
    let source = store::text(current);
    let revision = match serde_json::from_str::<Value>(&source) {
        Ok(Value::Object(map)) => match map.get("revision") {
            Some(Value::String(revision)) => revision.clone(),
            _ => return false,
        },
        _ => return false,
    };
    source == parsed.project_timeline(id, &revision)
}

pub fn sync(directory: &Path, touched: Option<&[String]>) -> Result<Synced, StoreError> {
    let file = store::calendar_file(directory)?;
    let _guard = store::lock(&file.target.canonical)?;
    let bytes = store::read_optional(&file.target.canonical)?;
    let source = bytes.as_deref().map(store::text).unwrap_or_default();
    let parsed = calendar::decode_records(&source)?;
    let mut synced = Synced {
        notes: file.notes,
        skipped: Vec::new(),
        failure: None,
    };
    if touched.is_some_and(<[String]>::is_empty) {
        return Ok(synced);
    }
    for project in projects(directory, &mut synced.skipped) {
        if touched.is_some_and(|touched| !touched.contains(&project.id)) {
            continue;
        }
        let relative = format!("{}/timeline/calendar.json", project.folder);
        let current = store::resolve_in_location(directory, &relative)
            .and_then(|target| vault_files::read_capped(&target, u64::MAX))
            .ok()
            .flatten();
        if current.is_some_and(|current| unchanged(&current, &parsed, &project.id)) {
            continue;
        }
        let written = store::resolve_in_location(directory, &relative).and_then(|target| {
            vault_files::write(
                &target,
                parsed
                    .project_timeline(&project.id, &parsed.revision)
                    .as_bytes(),
            )
        });
        if let Err(error) = written {
            synced.failure.get_or_insert(error);
        }
    }
    Ok(synced)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_ids_like_the_card_pattern() {
        assert_eq!(
            path_id(".tenon/projects/project_A1/project.md"),
            Some("project_A1")
        );
        assert_eq!(path_id("projects/PROJECT_b.MD"), Some("PROJECT_b"));
        assert_eq!(path_id("projects/project_.md"), None);
        assert_eq!(path_id("projects/project_x/PROJECT.md"), Some("project_x"));
        assert_eq!(path_id("project_y.md"), Some("project_y"));
        assert_eq!(path_id("projects/notes.md"), None);
        assert_eq!(path_id("projects/project_x/other.md"), None);
    }

    #[test]
    fn writes_each_touched_project_timeline_once() {
        let root = std::env::temp_dir().join(format!("tenon-timelines-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let card = root.join(".tenon/projects/project_01ABC/project.md");
        std::fs::create_dir_all(card.parent().unwrap()).unwrap();
        std::fs::write(
            &card,
            "---\nid: project_01ABC\ntitle: Acme\noutcome: Ship it\nstatus: active\n---\n",
        )
        .unwrap();
        std::fs::write(
            root.join(".tenon/calendar-v1.json"),
            r#"{"version":2,"revision":"rev_1","events":[{"id":"e1","title":"T","date":"2026-03-04","projectId":"project_01ABC","source":"local","syncState":"local"},{"id":"e2","title":"U","date":"2026-03-04","source":"local","syncState":"local"}],"tasks":[]}"#,
        )
        .unwrap();
        let timeline = root.join(".tenon/projects/project_01ABC/timeline/calendar.json");
        let synced = sync(&root, Some(&[])).unwrap();
        assert!(synced.failure.is_none() && !timeline.exists());
        sync(&root, None).unwrap();
        let written = std::fs::read_to_string(&timeline).unwrap();
        assert!(written.starts_with("{\n  \"version\": 2,\n  \"revision\": \"rev_1\",\n  \"events\": [\n    {\n      \"id\": \"e1\""));
        assert!(!written.contains("\"e2\"") && written.ends_with("\n}\n"));
        std::fs::write(&timeline, written.replace("rev_1", "rev_0")).unwrap();
        sync(&root, Some(&["project_01ABC".to_string()])).unwrap();
        assert!(std::fs::read_to_string(&timeline)
            .unwrap()
            .contains("rev_0"));
        std::fs::remove_dir_all(&root).unwrap();
    }
}
