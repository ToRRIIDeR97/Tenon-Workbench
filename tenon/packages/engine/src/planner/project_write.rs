use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use super::card::{self, Card, Opt, Place, Where};
use super::image;
use super::projects::{self, Listing, Loaded};
use super::store::{self, StoreError};
use crate::knowledge::vault_files::{self, Kind};
use crate::knowledge::vault_pages::{now_ms, trim, units};
use crate::knowledge::wiki_links::lowercase;
use crate::workspace;
use crate::yaml::dump::iso_string;

const REJECTED: StoreError = StoreError::Invalid("payload");
const INSTRUCTIONS_LIMIT: usize = 64 * 1024;
const EMPTY_TIMELINE: &[u8] =
    b"{\n  \"version\": 2,\n  \"revision\": \"\",\n  \"events\": [],\n  \"tasks\": []\n}\n";

type Record = Map<String, Value>;
type Saved<T> = Result<T, StoreError>;

fn record(payload: &str) -> Saved<Record> {
    match serde_json::from_str(payload) {
        Ok(Value::Object(record)) => Ok(record),
        _ => Err(REJECTED),
    }
}

fn text(record: &Record, name: &str) -> Saved<Option<Vec<u16>>> {
    match record.get(name) {
        None => Ok(None),
        Some(value) => Ok(Some(units(value.as_str().ok_or(REJECTED)?))),
    }
}

fn trimmed(record: &Record, name: &str) -> Saved<Option<Vec<u16>>> {
    Ok(text(record, name)?.map(|text| trim(&text).to_vec()))
}

fn optional(record: &Record, name: &str) -> Saved<Option<Opt>> {
    if matches!(record.get(name), Some(Value::Null)) {
        return Ok(Some(Opt::Undefined));
    }
    Ok(trimmed(record, name)?.map(|text| {
        if text.is_empty() {
            Opt::Undefined
        } else {
            Opt::Text(text)
        }
    }))
}

fn tags(record: &Record) -> Saved<Option<Vec<Vec<u16>>>> {
    let Some(value) = record.get("tags") else {
        return Ok(None);
    };
    let mut out = Vec::new();
    for tag in value.as_array().ok_or(REJECTED)? {
        let tag = trim(&units(tag.as_str().ok_or(REJECTED)?)).to_vec();
        if !tag.is_empty() {
            out.push(tag);
        }
    }
    Ok(Some(out))
}

fn place(record: &Record) -> Saved<Option<Where>> {
    let location = match record.get("location") {
        None => return Ok(None),
        Some(Value::Null) => return Ok(Some(Where::Undefined)),
        Some(value) => value.as_object().ok_or(REJECTED)?,
    };
    let filled = |name: &str| -> Saved<Option<Vec<u16>>> {
        Ok(trimmed(location, name)?.filter(|text| !text.is_empty()))
    };
    Ok(Some(Where::Place(Place {
        workspace_id: filled("workspaceId")?,
        display_path: trimmed(location, "displayPath")?.ok_or(REJECTED)?,
        path: filled("path")?,
    })))
}

fn frame_of(value: &Value) -> Saved<[f64; 3]> {
    let frame = value.as_object().ok_or(REJECTED)?;
    let number = |name| frame.get(name).and_then(Value::as_f64).ok_or(REJECTED);
    Ok([number("x")?, number("y")?, number("zoom")?])
}

fn frame(record: &Record, name: &str) -> Saved<Option<Option<[f64; 3]>>> {
    match record.get(name) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(value) => Ok(Some(Some(frame_of(value)?))),
    }
}

fn set<T>(slot: &mut T, value: Option<T>) {
    if let Some(value) = value {
        *slot = value;
    }
}

fn now() -> Vec<u16> {
    units(&iso_string(now_ms()).unwrap_or_default())
}

struct Known {
    id: String,
    name: Vec<u16>,
    path: Option<String>,
}

fn known(directory: &Path) -> Saved<Vec<Known>> {
    let listed = Listing::for_responses().list(directory, None).json;
    let projects: Vec<Value> = serde_json::from_str(&listed).map_err(|_| REJECTED)?;
    Ok(projects
        .iter()
        .map(|project| Known {
            id: project["id"].as_str().unwrap_or_default().to_string(),
            name: units(project["name"].as_str().unwrap_or_default()),
            path: project["location"]["path"].as_str().map(str::to_string),
        })
        .collect())
}

fn save(directory: &Path, loaded: &Loaded, card: &Card) -> Saved<String> {
    let source =
        card::encode(card, Some(&loaded.source), None).map_err(|_| StoreError::Invalid("card"))?;
    let target = store::resolve_in_location(directory, &loaded.path)?;
    if !vault_files::write_if_unchanged(&target, source.as_bytes(), &loaded.bytes)? {
        return Err(StoreError::Conflict("stale"));
    }
    Ok(card::response_json(card))
}

fn exclusive(directory: &Path) -> Saved<fs::File> {
    let real = store::canonical(directory).map_err(store::io("realPath"))?;
    store::lock_file(&format!("projects-{:016x}", store::fingerprint(&real)))
}

fn loaded(directory: &Path, id: &str) -> Saved<Loaded> {
    projects::load(directory, id).ok_or(StoreError::Missing)
}

pub fn update(directory: &Path, id: &str, payload: &str) -> Saved<String> {
    let record = record(payload)?;
    let expected = text(&record, "expectedUpdatedAt")?;
    let name = trimmed(&record, "name")?;
    let renamed = name.is_some();
    let _held = renamed.then(|| exclusive(directory)).transpose()?;
    let loaded = loaded(directory, id)?;
    let mut card = loaded.card.clone();
    if expected.is_some_and(|expected| expected != card.updated_at) {
        return Err(StoreError::Conflict("stale"));
    }
    set(&mut card.name, name);
    set(&mut card.outcome, trimmed(&record, "outcome")?);
    set(&mut card.template_id, optional(&record, "templateId")?);
    set(&mut card.instructions, trimmed(&record, "instructions")?);
    if let Some(status) = text(&record, "status")? {
        if !card::is_status(&status) {
            return Err(REJECTED);
        }
        card.status = status;
    }
    if let Some(progress) = record.get("progressPercent") {
        card.progress = progress.as_f64().ok_or(REJECTED)?;
    }
    set(
        &mut card.next_milestone,
        optional(&record, "nextMilestone")?,
    );
    set(&mut card.blocker, optional(&record, "blocker")?);
    set(&mut card.tags, tags(&record)?);
    set(&mut card.location, place(&record)?);
    set(&mut card.cover_frame, frame(&record, "coverFrame")?);
    set(&mut card.icon_frame, frame(&record, "iconFrame")?);
    card.updated_at = now();
    if renamed {
        let wanted = lowercase(trim(&card.name));
        let taken = known(directory)?
            .iter()
            .any(|project| project.id != id && lowercase(trim(&project.name)) == wanted);
        if taken {
            return Err(StoreError::Conflict("duplicate_name"));
        }
    }
    save(directory, &loaded, &card)
}

fn image_target(directory: &Path, card: &Card, name: &[u16]) -> Saved<PathBuf> {
    let folder = String::from_utf16(&card.folder).map_err(|_| REJECTED)?;
    let name = String::from_utf16(name).map_err(|_| REJECTED)?;
    store::resolve_in_location(directory, &format!("{folder}/{name}"))
}

fn discard(directory: &Path, card: &Card, name: &[u16]) {
    let _ = image_target(directory, card, name).and_then(|target| vault_files::remove(&target));
}

fn set_image(card: &mut Card, cover: bool, name: Option<Vec<u16>>, frame: Option<[f64; 3]>) {
    if cover {
        card.cover = name;
        card.cover_frame = frame;
    } else {
        card.icon = name;
        card.icon_frame = frame;
    }
    card.updated_at = now();
}

pub fn write_image(directory: &Path, id: &str, cover: bool, payload: &str) -> Saved<String> {
    let record = record(payload)?;
    let url = record
        .get("dataUrl")
        .and_then(Value::as_str)
        .ok_or(REJECTED)?;
    let frame = record.get("frame").map(frame_of).transpose()?;
    if frame.is_some_and(|frame| !card::valid_frame(&frame)) {
        return Err(REJECTED);
    }
    let image = image::decode(url).map_err(StoreError::Invalid)?;
    let loaded = loaded(directory, id)?;
    let mut card = loaded.card.clone();
    let kind = if cover { "cover" } else { "icon" };
    let name = units(&format!("{kind}.{}", image.extension));
    vault_files::write(&image_target(directory, &card, &name)?, &image.bytes)?;
    let previous = if cover { &card.cover } else { &card.icon };
    if let Some(previous) = previous
        .as_ref()
        .filter(|old| !old.is_empty() && **old != name)
    {
        discard(directory, &card, previous);
    }
    set_image(&mut card, cover, Some(name), frame);
    save(directory, &loaded, &card)
}

pub fn remove_image(directory: &Path, id: &str, cover: bool) -> Saved<String> {
    let loaded = loaded(directory, id)?;
    let mut card = loaded.card.clone();
    let name = if cover { &card.cover } else { &card.icon };
    let Some(name) = name.clone().filter(|name| !name.is_empty()) else {
        return Ok(card::response_json(&card));
    };
    set_image(&mut card, cover, None, None);
    let saved = save(directory, &loaded, &card)?;
    discard(directory, &card, &name);
    Ok(saved)
}

fn device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default();
    let numbered = |prefix: &str| {
        stem.len() == 4
            && stem.is_char_boundary(3)
            && stem[..3].eq_ignore_ascii_case(prefix)
            && stem.as_bytes()[3].is_ascii_digit()
    };
    ["con", "prn", "aux", "nul"]
        .iter()
        .any(|device| stem.eq_ignore_ascii_case(device))
        || numbered("com")
        || numbered("lpt")
}

pub fn folder_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if "<>:\"/\\|?*".contains(c) || c < ' ' {
                '-'
            } else {
                c
            }
        })
        .take(120)
        .collect();
    let cleaned = String::from_utf16_lossy(trim(&units(&cleaned)));
    let cleaned = cleaned.trim_end_matches(['.', ' ']);
    if cleaned.is_empty() {
        return "Project".into();
    }
    if cleaned.starts_with('.') || projects::valid_id(cleaned) || device_name(cleaned) {
        return format!("Project {cleaned}");
    }
    cleaned.into()
}

fn new_folder(directory: &Path, name: &str, projects: &[Known]) -> Saved<String> {
    let parents: Vec<String> = vault_files::entries(directory)
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| matches!(entry.kind, Kind::Directory))
        .map(|entry| entry.name)
        .filter(|name| name.eq_ignore_ascii_case("projects"))
        .collect();
    let parent = match parents.as_slice() {
        [] => "projects",
        [parent] => parent,
        _ => return Err(REJECTED),
    };
    let key = |folder: &str| {
        let path = store::normalize(&directory.join(folder));
        lowercase(&units(&path.to_string_lossy()))
    };
    let claimed: HashSet<Vec<u16>> = projects
        .iter()
        .filter_map(|project| project.path.as_deref())
        .filter(|path| !path.is_empty())
        .map(key)
        .collect();
    let base = folder_name(name);
    let mut index = 1;
    loop {
        let folder = match index {
            1 => format!("{parent}/{base}"),
            _ => format!("{parent}/{base} ({index})"),
        };
        if !claimed.contains(&key(&folder)) {
            return Ok(folder);
        }
        index += 1;
    }
}

pub fn create(directory: &Path, payload: &str, ulid: &str) -> Saved<String> {
    let record = record(payload)?;
    let name = trimmed(&record, "name")?.ok_or(REJECTED)?;
    let outcome = trimmed(&record, "outcome")?.ok_or(REJECTED)?;
    let template_id = optional(&record, "templateId")?.unwrap_or(Opt::Undefined);
    let instructions = trimmed(&record, "instructions")?.unwrap_or_default();
    let tags = tags(&record)?.unwrap_or_default();
    let place = place(&record)?.unwrap_or(Where::Undefined);
    let _held = exclusive(directory)?;
    let existing = known(directory)?;
    let folder = match place {
        Where::Place(_) => None,
        _ => Some(new_folder(
            directory,
            &String::from_utf16_lossy(&name),
            &existing,
        )?),
    };
    let id = format!("project_{ulid}");
    let at = now();
    let card = Card {
        folder: card::managed_folder(&units(&id)),
        id: units(&id),
        outcome,
        template_id,
        instructions,
        status: units("active"),
        progress: 0.0,
        next_milestone: Opt::Undefined,
        blocker: Opt::Undefined,
        tags,
        location: match &folder {
            Some(folder) => Where::Place(Place {
                workspace_id: None,
                display_path: units(folder),
                path: Some(units(folder)),
            }),
            None => place,
        },
        cover: None,
        icon: None,
        cover_frame: None,
        icon_frame: None,
        created_at: at.clone(),
        updated_at: at,
        name,
    };
    let body = format!(
        "# {}\n\n{}\n",
        String::from_utf16_lossy(&card.name),
        String::from_utf16_lossy(&card.outcome)
    );
    let source = card::encode(&card, None, Some(&body)).map_err(|_| StoreError::Invalid("card"))?;
    let wanted = lowercase(&card.name);
    if existing
        .iter()
        .any(|project| lowercase(&project.name) == wanted)
    {
        return Err(StoreError::Conflict("duplicate_name"));
    }
    let managed = format!(".tenon/projects/{id}");
    let files = [
        (format!("{managed}/project.md"), source.as_bytes()),
        (format!("{managed}/notes/.gitkeep"), b"".as_slice()),
        (format!("{managed}/timeline/calendar.json"), EMPTY_TIMELINE),
    ];
    let place_files = || -> Saved<()> {
        for (path, content) in &files {
            vault_files::write(&store::resolve_in_location(directory, path)?, content)?;
        }
        match &folder {
            Some(folder) => {
                fs::create_dir_all(directory.join(folder)).map_err(store::io("ensureDir"))
            }
            None => Ok(()),
        }
    };
    if let Err(error) = place_files() {
        for (path, _) in &files {
            let _ = store::resolve_in_location(directory, path)
                .and_then(|target| vault_files::remove(&target));
        }
        return Err(error);
    }
    Ok(card::created_json(&card))
}

pub fn write_instructions(directory: &Path, payload: &str) -> Saved<()> {
    let record = record(payload)?;
    let content = record
        .get("content")
        .and_then(Value::as_str)
        .filter(|content| content.len() <= INSTRUCTIONS_LIMIT)
        .ok_or(REJECTED)?;
    let target = store::resolve_in_location(directory, workspace::INSTRUCTIONS)?;
    vault_files::write(&target, content.as_bytes()).map(|_| ())
}

pub fn remove_instructions(directory: &Path) -> Saved<()> {
    let target = store::resolve_in_location(directory, workspace::INSTRUCTIONS)?;
    vault_files::remove(&target).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_folders_like_the_server() {
        for (name, folder) in [
            ("Acme", "Acme"),
            ("a/b: c?", "a-b- c-"),
            ("  Trail. . ", "Trail"),
            ("...", "Project"),
            (".hidden", "Project .hidden"),
            ("CON", "Project CON"),
            ("com1.txt", "Project com1.txt"),
            ("com10", "com10"),
            ("project_A1", "Project project_A1"),
        ] {
            assert_eq!(folder_name(name), folder, "{name}");
        }
    }

    #[test]
    fn creates_and_changes_a_project() {
        let base = std::env::temp_dir().join(format!("tenon-project-write-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let id = "project_01A";
        let made = create(&base, r#"{"name":" Acme ","outcome":"o"}"#, "01A").unwrap();
        assert!(made.contains(r#""name":"Acme""#) && made.contains(r#""path":"projects/Acme""#));
        assert!(base.join("projects/Acme").is_dir());
        assert_eq!(
            projects::read(&base, id).unwrap().replace(
                r#""cover":null,"icon":null,"coverFrame":null,"iconFrame":null,"#,
                ""
            ),
            made
        );
        let listed = Listing::for_responses().list(&base, None).json;
        assert_eq!(listed, format!("[{}]", projects::read(&base, id).unwrap()));
        assert!(listed.contains(r#""templateId":null"#) && listed.contains(r#""cover":null"#));
        assert!(!Listing::default().list(&base, None).json.contains("null"));
        assert!(create(&base, r#"{"name":"ACME","outcome":"o"}"#, "01B").is_err());
        assert!(!base.join(".tenon/projects/project_01B").exists());
        assert!(update(&base, id, r#"{"status":"gone"}"#).is_err());
        assert!(update(&base, id, r#"{"expectedUpdatedAt":"old"}"#).is_err());
        let next = update(&base, id, r#"{"tags":[" a ",""],"blocker":"b"}"#).unwrap();
        assert!(next.contains(r#""tags":["a"]"#) && next.contains(r#""blocker":"b""#));
        let image =
            r#"{"dataUrl":"data:image/gif;base64,R0lGODlh","frame":{"x":1,"y":2,"zoom":1.5}}"#;
        assert!(write_image(&base, id, true, image)
            .unwrap()
            .contains(r#""cover":"cover.gif""#));
        let file = base.join(".tenon/projects/project_01A/cover.gif");
        assert!(file.exists());
        assert!(remove_image(&base, id, true)
            .unwrap()
            .contains(r#""cover":null"#));
        assert!(!file.exists());
        fs::remove_dir_all(&base).unwrap();
    }
}
