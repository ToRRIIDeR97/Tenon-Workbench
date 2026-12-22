use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use super::vault_files;
use super::vault_pages::{fold, workspace_folders, WorkspaceFolder};
use crate::json::{js_trim, write_string};
use crate::planner::store::{canonical, io, StoreError};

const MACHINE_FILE: &str = "vault-machine.json";
const TITLE_LIMIT: usize = 200;

pub struct Workspace<'a> {
    pub directory: &'a str,
    pub name: &'a str,
    pub repository: Option<&'a str>,
}

pub struct Candidates<'a> {
    pub machine: &'a str,
    pub id: &'a str,
}

pub struct Opened {
    pub folder: String,
    pub directory: String,
    pub id: String,
    pub name: String,
    pub machine: String,
    pub damaged: bool,
}

pub enum OpenError {
    Store(StoreError),
    Unavailable(String),
    Exists(String),
}

impl From<StoreError> for OpenError {
    fn from(error: StoreError) -> Self {
        OpenError::Store(error)
    }
}

type Directories = Vec<(String, String)>;

pub struct Machine {
    pub machine: String,
    pub roots: Vec<(String, Directories)>,
}

fn strings(value: &Value) -> Option<Directories> {
    value
        .as_object()?
        .iter()
        .map(|(key, value)| Some((key.clone(), value.as_str()?.to_string())))
        .collect()
}

pub fn decode_machine(text: &str) -> Option<Machine> {
    let value: Value = serde_json::from_str(text).ok()?;
    let record = value.as_object()?;
    if record.get("version")?.as_f64() != Some(1.0) {
        return None;
    }
    let machine = record.get("machine")?.as_str()?.to_string();
    let roots = record
        .get("roots")?
        .as_object()?
        .iter()
        .map(|(key, value)| Some((key.clone(), strings(value)?)))
        .collect::<Option<Vec<_>>>()?;
    Some(Machine { machine, roots })
}

fn valid_machine(name: &str) -> bool {
    (1..=60).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

pub fn encode_machine(machine: &Machine) -> String {
    let mut out = Vec::new();
    out.extend_from_slice(b"{\n  \"version\": 1,\n  \"machine\": ");
    write_string(&mut out, &machine.machine);
    out.extend_from_slice(b",\n  \"roots\": ");
    if machine.roots.is_empty() {
        out.extend_from_slice(b"{}");
    } else {
        out.extend_from_slice(b"{\n");
        for (at, (root, directories)) in machine.roots.iter().enumerate() {
            if at > 0 {
                out.extend_from_slice(b",\n");
            }
            out.extend_from_slice(b"    ");
            write_string(&mut out, root);
            out.extend_from_slice(b": ");
            if directories.is_empty() {
                out.extend_from_slice(b"{}");
                continue;
            }
            out.extend_from_slice(b"{\n");
            for (index, (directory, id)) in directories.iter().enumerate() {
                if index > 0 {
                    out.extend_from_slice(b",\n");
                }
                out.extend_from_slice(b"      ");
                write_string(&mut out, directory);
                out.extend_from_slice(b": ");
                write_string(&mut out, id);
            }
            out.extend_from_slice(b"\n    }");
        }
        out.extend_from_slice(b"\n  }");
    }
    out.extend_from_slice(b"\n}\n");
    String::from_utf8(out).unwrap_or_default()
}

fn lookup<'a>(entries: &'a [(String, Directories)], root: &str) -> Option<&'a Directories> {
    entries
        .iter()
        .find(|(key, _)| key == root)
        .map(|(_, value)| value)
}

fn get<'a>(directories: &'a Directories, directory: &str) -> Option<&'a str> {
    directories
        .iter()
        .find(|(key, _)| key == directory)
        .map(|(_, id)| id.as_str())
}

fn read_machine(data: &Path, candidate: &str) -> Result<(Machine, bool), StoreError> {
    let file = data.join(MACHINE_FILE);
    let source = match fs::read(&file) {
        Ok(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(io("readFile")(error)),
    };
    let decoded = source
        .as_deref()
        .map(|text| text.strip_prefix('\u{feff}').unwrap_or(text))
        .and_then(decode_machine)
        .filter(|machine| valid_machine(&machine.machine));
    if let Some(machine) = decoded {
        return Ok((machine, false));
    }
    let damaged = source.is_some();
    if damaged {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|time| time.as_millis())
            .unwrap_or_default();
        let aside = data.join(format!("{MACHINE_FILE}.corrupt-{now}"));
        match fs::rename(&file, aside) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(io("rename")(error)),
        }
    }
    let machine = Machine {
        machine: candidate.to_string(),
        roots: Vec::new(),
    };
    vault_files::write(&file, encode_machine(&machine).as_bytes())?;
    Ok((machine, damaged))
}

pub fn folder_name(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| {
            if "<>:\"/\\|?*".contains(c) || (c as u32) < 0x20 {
                '-'
            } else {
                c
            }
        })
        .take(120)
        .collect();
    let cleaned = js_trim(&replaced).trim_end_matches(['.', ' ']).to_string();
    if cleaned.is_empty() {
        return "Project".into();
    }
    if cleaned.starts_with('.') || is_project_id(&cleaned) || is_reserved(&cleaned) {
        return format!("Project {cleaned}");
    }
    cleaned
}

fn is_project_id(name: &str) -> bool {
    name.len() > 8
        && name.is_char_boundary(8)
        && name[..8].eq_ignore_ascii_case("project_")
        && name[8..].bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn is_reserved(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let stem_ok = |stem: &str| {
        lower.starts_with(stem) && matches!(lower.as_bytes().get(stem.len()), None | Some(b'.'))
    };
    ["con", "prn", "aux", "nul"]
        .iter()
        .any(|stem| stem_ok(stem))
        || ["com", "lpt"].iter().any(|stem| {
            lower.starts_with(stem)
                && lower.as_bytes().get(3).is_some_and(u8::is_ascii_digit)
                && matches!(lower.as_bytes().get(4), None | Some(b'.'))
        })
}

pub fn unique_folder(base: &str, taken: &[String]) -> String {
    let folded: Vec<Vec<u16>> = taken.iter().map(|name| fold(name)).collect();
    let name: String = base.nfc().collect();
    (1..)
        .map(|index| {
            if index == 1 {
                name.clone()
            } else {
                format!("{name} ({index})")
            }
        })
        .find(|candidate| !folded.contains(&fold(candidate)))
        .unwrap_or(name)
}

fn workspace_json(id: &str, name: &str, repository: Option<&str>) -> String {
    let mut out = b"{\n  \"version\": 1,\n  \"id\": ".to_vec();
    write_string(&mut out, id);
    out.extend_from_slice(b",\n  \"name\": ");
    write_string(&mut out, name);
    if let Some(repository) = repository {
        out.extend_from_slice(b",\n  \"repository\": ");
        write_string(&mut out, repository);
    }
    out.extend_from_slice(b"\n}\n");
    String::from_utf8(out).unwrap_or_default()
}

fn create_workspace_folder(
    root: &Path,
    workspace: &Workspace,
    id: &str,
    existing: &[WorkspaceFolder],
) -> Result<WorkspaceFolder, OpenError> {
    let mut taken: Vec<String> = vault_files::entries(root)
        .unwrap_or_default()
        .into_iter()
        .map(|entry| entry.name)
        .collect();
    taken.extend(existing.iter().map(|item| item.folder.clone()));
    let trimmed = js_trim(workspace.name);
    let name: String = (if trimmed.is_empty() {
        "Workspace"
    } else {
        trimmed
    })
    .chars()
    .take(TITLE_LIMIT)
    .collect();
    let folder = unique_folder(&folder_name(&name), &taken);
    let repository = workspace.repository.filter(|value| !value.is_empty());
    let file = root.join(&folder).join("workspace.json");
    if !vault_files::create(&file, workspace_json(id, &name, repository).as_bytes())? {
        return Err(OpenError::Exists(file.to_string_lossy().into_owned()));
    }
    Ok(WorkspaceFolder {
        folder,
        id: id.to_string(),
        name,
        repository: repository.map(str::to_string),
    })
}

pub fn open(
    root: &Path,
    data: &Path,
    workspace: &Workspace,
    candidates: &Candidates,
) -> Result<Opened, OpenError> {
    fs::create_dir_all(root).map_err(io("makeDirectory"))?;
    let (mut machine, damaged) = read_machine(data, candidates.machine)?;
    let root_key = root.to_string_lossy().into_owned();
    let mapped = lookup(&machine.roots, &root_key)
        .and_then(|directories| get(directories, workspace.directory))
        .map(str::to_string);
    let scan = workspace_folders(root);
    let known = mapped.clone().or_else(|| {
        machine
            .roots
            .iter()
            .filter_map(|(_, directories)| get(directories, workspace.directory))
            .find(|id| scan.found.iter().any(|item| item.id == *id))
            .map(str::to_string)
    });
    let repository = workspace.repository.filter(|value| !value.is_empty());
    let found = scan
        .found
        .iter()
        .find(|item| known.as_deref() == Some(item.id.as_str()))
        .or_else(|| {
            repository.and_then(|repository| {
                scan.found
                    .iter()
                    .find(|item| item.repository.as_deref() == Some(repository))
            })
        });
    let expected = workspace.repository.is_some()
        || machine
            .roots
            .iter()
            .any(|(_, directories)| get(directories, workspace.directory).is_some());
    if found.is_none() && expected {
        if let Some(file) = scan.unreadable.first() {
            return Err(OpenError::Unavailable(file.clone()));
        }
    }
    let entry = match found {
        Some(found) => WorkspaceFolder {
            folder: found.folder.clone(),
            id: found.id.clone(),
            name: found.name.clone(),
            repository: found.repository.clone(),
        },
        None => create_workspace_folder(
            root,
            workspace,
            known.as_deref().unwrap_or(candidates.id),
            &scan.found,
        )?,
    };
    if mapped.as_deref() != Some(entry.id.as_str()) {
        let slot = match machine.roots.iter().position(|(key, _)| *key == root_key) {
            Some(at) => at,
            None => {
                machine.roots.push((root_key.clone(), Vec::new()));
                machine.roots.len() - 1
            }
        };
        let directories = &mut machine.roots[slot].1;
        match directories
            .iter_mut()
            .find(|(key, _)| key == workspace.directory)
        {
            Some(pair) => pair.1 = entry.id.clone(),
            None => directories.push((workspace.directory.to_string(), entry.id.clone())),
        }
        vault_files::write(
            &data.join(MACHINE_FILE),
            encode_machine(&machine).as_bytes(),
        )?;
    }
    let directory = canonical(&root.join(&entry.folder)).map_err(io("realPath"))?;
    Ok(Opened {
        folder: entry.folder,
        directory: directory.to_string_lossy().into_owned(),
        id: entry.id,
        name: entry.name,
        machine: machine.machine,
        damaged,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_folders_like_projects() {
        assert_eq!(folder_name("  a/b:c.  "), "a-b-c");
        assert_eq!(folder_name(""), "Project");
        assert_eq!(folder_name("..."), "Project");
        assert_eq!(folder_name(".git"), "Project .git");
        assert_eq!(folder_name("CON.txt"), "Project CON.txt");
        assert_eq!(folder_name("com1"), "Project com1");
        assert_eq!(folder_name("com"), "com");
        assert_eq!(folder_name("project_01AB"), "Project project_01AB");
        assert_eq!(
            unique_folder("Work", &["work".into(), "Work (2)".into()]),
            "Work (3)"
        );
    }

    #[test]
    fn round_trips_machines() {
        let machine = decode_machine(
            r#"{"version":1,"machine":"m-1","roots":{"/v":{"/w":"workspace_1"},"/e":{}},"x":2}"#,
        )
        .unwrap();
        assert_eq!(
            encode_machine(&machine),
            "{\n  \"version\": 1,\n  \"machine\": \"m-1\",\n  \"roots\": {\n    \"/v\": {\n      \"/w\": \"workspace_1\"\n    },\n    \"/e\": {}\n  }\n}\n"
        );
        assert!(decode_machine(r#"{"version":1,"machine":"m","roots":[]}"#).is_none());
        assert!(decode_machine(r#"{"version":1,"machine":"m","roots":{"r":{"a":1}}}"#).is_none());
        assert!(!valid_machine("bad name"));
    }
}
