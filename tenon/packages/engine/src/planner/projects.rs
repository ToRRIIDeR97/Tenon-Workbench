use std::collections::HashMap;
use std::path::Path;

use serde_json::Value;

use super::card;
use super::cards::{Cards, Found};
use super::image;
use super::store;
use super::timelines::{path_id, rank, Skipped};
use crate::collate;
use crate::knowledge::vault_files;

const INVALID: &str = "BrainProject.InvalidError";
const CARD_LIMIT: u64 = 1024 * 1024;

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() > 8
        && id.is_char_boundary(8)
        && id[..8].eq_ignore_ascii_case("project_")
        && id[8..].bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn card_path(directory: &Path, id: &str) -> String {
    [
        format!(".tenon/projects/{id}/project.md"),
        format!("projects/{id}/project.md"),
    ]
    .into_iter()
    .find(|candidate| directory.join(candidate).exists())
    .unwrap_or_else(|| format!("projects/{id}.md"))
}

pub(crate) struct Loaded {
    pub card: card::Card,
    pub path: String,
    pub source: String,
    pub bytes: Vec<u8>,
}

pub(crate) fn load(directory: &Path, id: &str) -> Option<Loaded> {
    if !valid_id(id) {
        return None;
    }
    let path = card_path(directory, id);
    let target = store::resolve_in_location(directory, &path).ok()?;
    let bytes = vault_files::read_capped(&target, CARD_LIMIT).ok()??;
    let text = String::from_utf8_lossy(&bytes);
    let source = text.strip_prefix('\u{feff}').unwrap_or(&text).to_string();
    let card = card::decode(&source, &path).ok()?.card;
    let expected = path_id(&path)?;
    let owned = card.id.iter().copied().eq(expected.encode_utf16());
    owned.then_some(Loaded {
        card,
        path,
        source,
        bytes,
    })
}

pub fn read(directory: &Path, id: &str) -> Option<String> {
    load(directory, id).map(|loaded| card::response_json(&loaded.card))
}

fn image_name(name: &str, kind: &str) -> bool {
    name.strip_prefix(kind)
        .and_then(|rest| rest.strip_prefix('.'))
        .is_some_and(|extension| ["png", "jpg", "gif", "webp"].contains(&extension))
}

pub fn image(directory: &Path, id: &str, cover: bool) -> Option<String> {
    let card = load(directory, id)?.card;
    let kind = if cover { "cover" } else { "icon" };
    let name = if cover { &card.cover } else { &card.icon };
    let name = name.as_ref().and_then(|name| String::from_utf16(name).ok());
    let Some(name) = name.filter(|name| image_name(name, kind)) else {
        return Some("{\"dataUrl\":null}".to_string());
    };
    let folder = String::from_utf16(&card.folder).ok()?;
    let target = store::resolve_in_location(directory, &format!("{folder}/{name}")).ok()?;
    let mut out = b"{\"dataUrl\":".to_vec();
    let url = vault_files::read_capped(&target, u64::MAX)
        .ok()?
        .and_then(|bytes| image::data_url(&name, &bytes));
    match url {
        Some(url) => crate::json::write_string(&mut out, &url),
        None => out.extend_from_slice(b"null"),
    }
    out.push(b'}');
    String::from_utf8(out).ok()
}

struct Entry {
    json: String,
    id: String,
    status: u8,
    updated: Vec<u8>,
    name: Vec<u8>,
}

pub struct Listed {
    pub json: String,
    pub skipped: Vec<Skipped>,
}

#[derive(Default)]
pub struct Listing {
    cards: Cards,
    infos: HashMap<u32, Result<Entry, &'static str>>,
}

fn entry(json: String) -> Result<Entry, &'static str> {
    let Ok(Value::Object(info)) = serde_json::from_str::<Value>(&json) else {
        return Err(INVALID);
    };
    let text = |key: &str| {
        info.get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let status = match info.get("status").and_then(Value::as_str) {
        Some("active") => 0,
        Some("paused") => 1,
        _ => 2,
    };
    Ok(Entry {
        id: text("id"),
        status,
        updated: collate::key_str(&text("updatedAt")).bytes(),
        name: collate::key_str(&text("name")).bytes(),
        json,
    })
}

impl Listing {
    pub fn for_responses() -> Listing {
        Listing {
            cards: Cards::for_responses(),
            infos: HashMap::new(),
        }
    }

    pub fn forget(&mut self, canonical: &Path) {
        self.cards.forget(canonical);
    }

    pub fn list(&mut self, directory: &Path, limit: Option<usize>) -> Listed {
        let found = self.cards.scan(directory).unwrap_or_default();
        let mut previous = std::mem::take(&mut self.infos);
        let mut skipped = Vec::new();
        let mut cards = Vec::new();
        for (path, card) in found {
            let (stamp, loaded) = match card {
                Found::Skipped(error) => {
                    skipped.push(Skipped {
                        path,
                        error: Some(error),
                    });
                    continue;
                }
                Found::Cached(stamp) => (stamp, previous.remove(&stamp).unwrap_or(Err(INVALID))),
                Found::Fresh { stamp, info } => (stamp, info.and_then(entry)),
            };
            match &loaded {
                Err(error) => skipped.push(Skipped {
                    path,
                    error: Some(error),
                }),
                Ok(entry) if path_id(&path) != Some(entry.id.as_str()) => {
                    skipped.push(Skipped { path, error: None })
                }
                Ok(_) => cards.push((rank(&path), stamp)),
            }
            self.infos.insert(stamp, loaded);
        }
        cards.sort_by_key(|(rank, _)| *rank);
        let mut order: Vec<&str> = Vec::new();
        let mut by_id: HashMap<&str, &Entry> = HashMap::new();
        for (_, stamp) in &cards {
            let Some(Ok(entry)) = self.infos.get(stamp) else {
                continue;
            };
            if by_id.insert(entry.id.as_str(), entry).is_none() {
                order.push(entry.id.as_str());
            }
        }
        let mut projects: Vec<&Entry> = order
            .iter()
            .filter_map(|id| by_id.get(id).copied())
            .collect();
        projects.sort_by(|left, right| {
            left.status
                .cmp(&right.status)
                .then_with(|| right.updated.cmp(&left.updated))
                .then_with(|| left.name.cmp(&right.name))
        });
        let mut json = String::from("[");
        for (at, project) in projects
            .iter()
            .take(limit.unwrap_or(usize::MAX))
            .enumerate()
        {
            if at > 0 {
                json.push(',');
            }
            json.push_str(&project.json);
        }
        json.push(']');
        Listed { json, skipped }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn card(id: &str, name: &str, status: &str, updated: &str) -> String {
        format!(
            "---\nid: {id}\ntitle: {name}\noutcome: Ship\nstatus: {status}\nupdatedAt: \"{updated}\"\n---\n"
        )
    }

    fn ids(listed: &Listed) -> Vec<String> {
        let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&listed.json) else {
            panic!("not an array");
        };
        items
            .iter()
            .map(|item| item["id"].as_str().unwrap_or_default().to_string())
            .collect()
    }

    #[test]
    fn sorts_by_status_then_newest_then_name_and_keeps_the_managed_card() {
        let root = std::env::temp_dir().join(format!("tenon-projects-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let managed = root.join(".tenon/projects");
        fs::create_dir_all(&managed).unwrap();
        let write = |file: &str, source: String| {
            let folder = managed.join(file.trim_end_matches(".md"));
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join("project.md"), source).unwrap();
        };
        write(
            "project_A.md",
            card("project_A", "Alpha", "paused", "2026-03-01T00:00:00.000Z"),
        );
        write(
            "project_B.md",
            card("project_B", "beta", "active", "2026-02-01T00:00:00.000Z"),
        );
        write(
            "project_C.md",
            card("project_C", "Gamma", "active", "2026-02-01T00:00:00.000Z"),
        );
        write(
            "project_D.md",
            card("project_D", "Delta", "archived", "2026-04-01T00:00:00.000Z"),
        );
        write(
            "project_E.md",
            card("project_X", "Wrong", "active", "2026-05-01T00:00:00.000Z"),
        );
        write("project_F.md", "not a card".into());
        let legacy = root.join("projects");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(
            legacy.join("project_B.md"),
            card("project_B", "Legacy", "active", "2026-09-01T00:00:00.000Z"),
        )
        .unwrap();
        let mut listing = Listing::default();
        let first = listing.list(&root, None);
        assert_eq!(
            ids(&first),
            ["project_B", "project_C", "project_A", "project_D"]
        );
        assert!(first.json.contains("\"name\":\"beta\""));
        let mut skipped: Vec<_> = first
            .skipped
            .iter()
            .map(|item| (item.path.clone(), item.error))
            .collect();
        skipped.sort();
        assert_eq!(
            skipped,
            [
                (".tenon/projects/project_E/project.md".to_string(), None),
                (
                    ".tenon/projects/project_F/project.md".to_string(),
                    Some(INVALID)
                ),
            ]
        );
        let second = listing.list(&root, None);
        assert_eq!(second.json, first.json);
        assert_eq!(
            ids(&listing.list(&root, Some(2))),
            ["project_B", "project_C"]
        );
        assert_eq!(second.skipped.len(), 2);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reads_one_card_from_the_first_layout_that_has_it() {
        let root = std::env::temp_dir().join(format!("tenon-project-read-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("projects/project_B")).unwrap();
        fs::write(
            root.join("projects/project_A.md"),
            card("project_A", "Flat", "active", "2026-01-01T00:00:00.000Z"),
        )
        .unwrap();
        fs::write(
            root.join("projects/project_B/project.md"),
            format!(
                "\u{feff}{}",
                card("project_B", "Folder", "paused", "2026-01-01T00:00:00.000Z")
            ),
        )
        .unwrap();
        fs::write(
            root.join("projects/project_B.md"),
            card(
                "project_B",
                "Shadowed",
                "active",
                "2026-01-01T00:00:00.000Z",
            ),
        )
        .unwrap();
        fs::write(root.join("projects/project_C.md"), "---\nid: [\n---\n").unwrap();
        fs::write(
            root.join("projects/project_E.md"),
            card("project_F", "Other", "active", "2026-01-01T00:00:00.000Z"),
        )
        .unwrap();
        assert_eq!(read(&root, "project_E"), None);
        assert!(read(&root, "project_A")
            .unwrap()
            .contains("\"name\":\"Flat\""));
        assert!(read(&root, "project_B")
            .unwrap()
            .contains("\"name\":\"Folder\""));
        assert_eq!(read(&root, "project_C"), None);
        assert_eq!(read(&root, "project_D"), None);
        assert_eq!(read(&root, "project_../x"), None);
        assert_eq!(read(&root, "project_"), None);
        assert_eq!(
            image(&root, "project_A", true).as_deref(),
            Some("{\"dataUrl\":null}")
        );
        fs::write(
            root.join("projects/project_G.md"),
            "---\nid: project_G\ntitle: G\noutcome: O\nstatus: active\ncover: cover.png\nicon: cover.png\n---\n",
        )
        .unwrap();
        fs::create_dir_all(root.join("projects/project_G")).unwrap();
        assert_eq!(
            image(&root, "project_G", true).as_deref(),
            Some("{\"dataUrl\":null}")
        );
        fs::write(root.join("projects/project_G/cover.png"), [1, 2, 3]).unwrap();
        assert_eq!(
            image(&root, "project_G", true).as_deref(),
            Some("{\"dataUrl\":null}")
        );
        fs::write(
            root.join("projects/project_G/cover.png"),
            [0x89, b'P', b'N', b'G', 13, 10, 26, 10],
        )
        .unwrap();
        assert_eq!(
            image(&root, "project_G", true).as_deref(),
            Some("{\"dataUrl\":\"data:image/png;base64,iVBORw0KGgo=\"}")
        );
        assert_eq!(
            image(&root, "project_G", false).as_deref(),
            Some("{\"dataUrl\":null}")
        );
        let _ = fs::remove_dir_all(&root);
    }
}
