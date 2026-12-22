use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_FILE_BYTES: u64 = 1024 * 1024;
const MAX_SYNC_FILE_BYTES: u64 = 8 * 1024 * 1024;
const VERSION: i64 = 5;
const OLDEST_VERSION: i64 = 3;
const MODES: [&str; 4] = ["shared", "append", "custom", "off"];
const MAX_FILES: usize = 200;
const ENTRY_FILE: &str = "SKILL.md";
const KEPT_BACKUPS: usize = 5;
const CHECK_INTERVAL: Duration = Duration::from_secs(5);
const FULL_CHECK_TICKS: u64 = 12;
const IDENTIFIER: &str = "app.harnesssync.desktop";
const WINDOWS_IMAGE: &str = "harness-sync.exe";

pub const TOOLS: [(&str, &str, &str); 7] = [
    ("tenon", "Tenon", ""),
    ("claude", "Claude Code", "claude"),
    ("codex", "Codex", "codex"),
    ("opencode", "OpenCode", "opencode"),
    ("antigravity", "Antigravity", "agy"),
    ("command-code", "Command Code", "commandcode"),
    ("codetonomy", "CodeTonomy", "Codetonomy"),
];

fn find_tool(id: &Value) -> Option<&'static (&'static str, &'static str, &'static str)> {
    let id = id.as_str()?;
    TOOLS.iter().find(|tool| tool.0 == id)
}

fn tool_name(id: &str) -> Option<&'static str> {
    TOOLS.iter().find(|tool| tool.0 == id).map(|tool| tool.0)
}

pub fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn now_rfc3339() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

fn io_message(error: &std::io::Error) -> String {
    error.to_string()
}

fn read_text(file: &Path, limit: u64) -> Result<Option<String>, String> {
    let info = match std::fs::symlink_metadata(file) {
        Ok(info) => info,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_message(&error)),
    };
    if info.file_type().is_symlink() {
        return Err("is a symbolic link, so Tenon leaves it alone".into());
    }
    if !info.is_file() {
        return Err("is not a regular file".into());
    }
    if info.len() > limit {
        return Err(format!("is larger than {} MB", limit / (1024 * 1024)));
    }
    let bytes = std::fs::read(file).map_err(|error| io_message(&error))?;
    String::from_utf8(bytes).map(Some).map_err(|_| "is not UTF-8 text".into())
}

fn write_atomic(file: &Path, content: &str) -> Result<(), String> {
    use std::io::Write;
    let dir = file.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir).map_err(|error| io_message(&error))?;
    let name = file.file_name().map(|name| name.to_string_lossy().to_string()).unwrap_or_default();
    let temp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    let result = (|| {
        let mut handle = std::fs::File::create(&temp)?;
        handle.write_all(content.as_bytes())?;
        handle.sync_all()?;
        drop(handle);
        std::fs::rename(&temp, file)
    })();
    if let Err(error) = result {
        let _ = std::fs::remove_file(&temp);
        return Err(io_message(&error));
    }
    Ok(())
}

fn basename(file: &str) -> String {
    Path::new(file).file_name().map(|name| name.to_string_lossy().to_string()).unwrap_or_default()
}

#[derive(Clone, Default)]
struct State {
    sync_file: Option<String>,
    device_name: Option<String>,
    applied: BTreeMap<String, String>,
    applied_skills: BTreeMap<String, String>,
    written_skills: Vec<String>,
    last_file_hash: Option<String>,
    order: (Vec<String>, Vec<String>),
}

fn string_record(value: Option<&Value>, key: &str) -> Result<(BTreeMap<String, String>, Vec<String>), String> {
    let Some(value) = value.filter(|value| !value.is_null()) else { return Ok(Default::default()) };
    let object = value.as_object().ok_or(format!("{key} is malformed"))?;
    let mut out = BTreeMap::new();
    let mut order = Vec::new();
    for (name, item) in object {
        out.insert(name.clone(), item.as_str().ok_or(format!("{key} is malformed"))?.to_string());
        order.push(name.clone());
    }
    Ok((out, order))
}

fn parse_state(text: &str) -> Result<State, String> {
    let value: Value = serde_json::from_str(text).map_err(|error| error.to_string())?;
    let optional = |key: &str| -> Result<Option<String>, String> {
        match value.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text.clone())),
            _ => Err(format!("{key} is malformed")),
        }
    };
    let (applied, applied_order) = string_record(value.get("applied"), "applied")?;
    let (applied_skills, skills_order) = string_record(value.get("appliedSkills"), "appliedSkills")?;
    let written = match value.get("writtenSkills") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items.iter().map(|item| item.as_str().map(str::to_string)).collect::<Option<Vec<_>>>().ok_or("writtenSkills is malformed")?,
        _ => return Err("writtenSkills is malformed".into()),
    };
    Ok(State {
        sync_file: optional("syncFile")?,
        device_name: optional("deviceName")?,
        applied,
        applied_skills,
        written_skills: written,
        last_file_hash: optional("lastFileHash")?,
        order: (applied_order, skills_order),
    })
}

fn ordered(record: &BTreeMap<String, String>, order: &[String]) -> Map<String, Value> {
    let mut out = Map::new();
    for key in order {
        if let Some(value) = record.get(key) {
            out.insert(key.clone(), json!(value));
        }
    }
    for (key, value) in record {
        if !out.contains_key(key) {
            out.insert(key.clone(), json!(value));
        }
    }
    out
}

fn save_state(file: &Path, state: &State) -> Result<(), String> {
    let mut out = Map::new();
    if let Some(sync) = &state.sync_file {
        out.insert("syncFile".into(), json!(sync));
    }
    if let Some(name) = &state.device_name {
        out.insert("deviceName".into(), json!(name));
    }
    out.insert("applied".into(), Value::Object(ordered(&state.applied, &state.order.0)));
    out.insert("appliedSkills".into(), Value::Object(ordered(&state.applied_skills, &state.order.1)));
    out.insert("writtenSkills".into(), json!(state.written_skills));
    if let Some(hash) = &state.last_file_hash {
        out.insert("lastFileHash".into(), json!(hash));
    }
    write_atomic(file, &serde_json::to_string_pretty(&Value::Object(out)).expect("state json"))
}

fn load_state(file: &Path) -> (State, Option<String>) {
    let parsed = read_text(file, MAX_FILE_BYTES).and_then(|text| text.map(|text| parse_state(&text)).unwrap_or_else(|| Ok(State::default())));
    match parsed {
        Ok(state) => (state, None),
        Err(error) => {
            let seconds = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            let aside = PathBuf::from(format!("{}.unreadable-{seconds}", file.display()));
            let warning = match std::fs::rename(file, &aside) {
                Ok(()) => format!("Harness sync settings could not be read and were reset. The old copy is {}.", basename(&aside.to_string_lossy())),
                Err(moved) => format!("Harness sync settings could not be read ({error}) or moved aside ({}) and were reset.", io_message(&moved)),
            };
            (State::default(), Some(warning))
        }
    }
}

#[derive(Clone)]
pub struct Locations {
    home: PathBuf,
    codex_home: Option<PathBuf>,
    claude_dir: Option<PathBuf>,
    codetonomy_home: Option<PathBuf>,
    xdg_config: Option<PathBuf>,
    path_env: Option<String>,
    windows: bool,
}

fn absolute(value: Option<String>) -> Option<PathBuf> {
    value.map(PathBuf::from).filter(|path| path.is_absolute())
}

pub fn locations_from_env(home: PathBuf) -> Locations {
    Locations {
        home,
        codex_home: absolute(std::env::var("CODEX_HOME").ok()),
        claude_dir: absolute(std::env::var("CLAUDE_CONFIG_DIR").ok()),
        codetonomy_home: absolute(std::env::var("CODETONOMY_HOME").ok()),
        xdg_config: absolute(std::env::var("XDG_CONFIG_HOME").ok()),
        path_env: std::env::var("PATH").or_else(|_| std::env::var("Path")).ok(),
        windows: cfg!(windows),
    }
}

pub fn sandboxed_locations(home: PathBuf) -> Locations {
    Locations { home, codex_home: None, claude_dir: None, codetonomy_home: None, xdg_config: None, path_env: None, windows: cfg!(windows) }
}

fn config_dir(locations: &Locations, id: &str) -> PathBuf {
    let xdg = locations.xdg_config.clone().unwrap_or_else(|| locations.home.join(".config"));
    match id {
        "codex" => locations.codex_home.clone().unwrap_or_else(|| locations.home.join(".codex")),
        "claude" => locations.claude_dir.clone().unwrap_or_else(|| locations.home.join(".claude")),
        "opencode" => xdg.join("opencode"),
        "tenon" => xdg.join("tenon-workbench"),
        "antigravity" => locations.home.join(".gemini"),
        "codetonomy" => locations.codetonomy_home.clone().unwrap_or_else(|| locations.home.join(".codetonomy")),
        _ => locations.home.join(".commandcode"),
    }
}

fn instructions_file(locations: &Locations, id: &str) -> PathBuf {
    let file = match id {
        "claude" => "CLAUDE.md",
        "antigravity" => "GEMINI.md",
        _ => "AGENTS.md",
    };
    config_dir(locations, id).join(file)
}

fn skills_dir(locations: &Locations, id: &str) -> PathBuf {
    if id == "antigravity" {
        config_dir(locations, id).join("antigravity").join("skills")
    } else {
        config_dir(locations, id).join("skills")
    }
}

fn installed(locations: &Locations, id: &str) -> bool {
    if id == "tenon" || config_dir(locations, id).is_dir() {
        return true;
    }
    let command = TOOLS.iter().find(|tool| tool.0 == id).map(|tool| tool.2).unwrap_or_default();
    let Some(path_env) = locations.path_env.as_ref().filter(|_| !command.is_empty()) else { return false };
    let names: Vec<String> = if locations.windows { ["exe", "cmd", "bat", "ps1"].iter().map(|ext| format!("{command}.{ext}")).collect() } else { vec![command.to_string()] };
    let delimiter = if locations.windows { ';' } else { ':' };
    path_env.split(delimiter).filter(|dir| !dir.is_empty()).any(|dir| names.iter().any(|name| Path::new(dir).join(name).is_file()))
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

#[derive(Clone, PartialEq)]
struct Preset {
    mode: String,
    text: String,
    skill_mode: Option<String>,
    skill_extras: Vec<String>,
}

impl Preset {
    fn default_preset() -> Self {
        Preset { mode: "shared".into(), text: String::new(), skill_mode: None, skill_extras: Vec::new() }
    }

    fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("mode".into(), json!(self.mode));
        out.insert("text".into(), json!(self.text));
        if let Some(mode) = &self.skill_mode {
            out.insert("skillMode".into(), json!(mode));
        }
        if !self.skill_extras.is_empty() {
            out.insert("skillExtras".into(), json!(self.skill_extras));
        }
        Value::Object(out)
    }

    fn is_default(&self) -> bool {
        self.mode == "shared" && self.text.is_empty() && self.skill_mode.as_deref().unwrap_or("shared") == "shared" && self.skill_extras.is_empty()
    }
}

type Skill = BTreeMap<String, String>;

#[derive(Clone)]
struct Document {
    revision: i64,
    updated_at: String,
    updated_by: String,
    shared: String,
    tools: Vec<(String, Preset)>,
    shared_skills: Vec<String>,
    skills: BTreeMap<String, Skill>,
}

impl Document {
    fn preset(&self, id: &str) -> Preset {
        self.tools.iter().find(|(name, _)| name == id).map(|(_, preset)| preset.clone()).unwrap_or_else(Preset::default_preset)
    }

    fn tools_json(&self) -> Value {
        Value::Object(self.tools.iter().map(|(id, preset)| (id.clone(), preset.to_json())).collect())
    }
}

fn render(document: &Document, id: &str) -> Option<String> {
    let tool = document.preset(id);
    let text = match tool.mode.as_str() {
        "off" => return None,
        "shared" => document.shared.clone(),
        "custom" => tool.text.clone(),
        _ if tool.text.trim().is_empty() => document.shared.clone(),
        _ if document.shared.trim().is_empty() => tool.text.clone(),
        _ => format!("{}\n\n{}", document.shared.trim_end(), tool.text.trim_start()),
    };
    Some(if text.is_empty() || text.ends_with('\n') { text } else { format!("{text}\n") })
}

fn skill_set(document: &Document, id: &str) -> Option<BTreeMap<String, Skill>> {
    let tool = document.tools.iter().find(|(name, _)| name == id).map(|(_, preset)| preset);
    let extras = tool.map(|tool| tool.skill_extras.clone()).unwrap_or_default();
    let mode = tool.and_then(|tool| tool.skill_mode.clone()).unwrap_or_else(|| "shared".into());
    let names: Vec<String> = match mode.as_str() {
        "off" => return None,
        "shared" => document.shared_skills.clone(),
        "append" => document.shared_skills.iter().chain(extras.iter()).cloned().collect(),
        _ => extras,
    };
    Some(names.into_iter().filter_map(|name| document.skills.get(&name).map(|skill| (name, skill.clone()))).collect())
}

fn referenced_skills(shared: &[String], tools: &[(String, Preset)]) -> BTreeSet<String> {
    shared.iter().cloned().chain(tools.iter().flat_map(|(_, tool)| tool.skill_extras.clone())).collect()
}

fn string_list(value: Option<&Value>, what: &str) -> Result<Vec<String>, String> {
    match value {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => items.iter().map(|item| item.as_str().map(str::to_string)).collect::<Option<Vec<_>>>().ok_or(format!("{what} is malformed")),
        Some(_) => Err(format!("{what} is malformed")),
    }
}

fn tool_preset(value: &Value, id: &str) -> Result<Preset, String> {
    let object = value.as_object().ok_or(format!("The preset for {id} is malformed"))?;
    let mode = object.get("mode").and_then(Value::as_str).unwrap_or_default();
    let skill_mode = match object.get("skillMode") {
        None | Some(Value::Null) => "shared",
        Some(value) => value.as_str().unwrap_or_default(),
    };
    if !MODES.contains(&mode) || !MODES.contains(&skill_mode) {
        return Err(format!("The preset for {id} has an unknown mode"));
    }
    let text = match object.get("text") {
        None => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(_) => return Err(format!("The preset for {id} is malformed")),
    };
    let extras = string_list(object.get("skillExtras"), &format!("The skill list for {id}"))?;
    Ok(Preset { mode: mode.into(), text, skill_mode: (skill_mode != "shared").then(|| skill_mode.to_string()), skill_extras: extras })
}

fn tool_presets(tools: Option<&Value>, tenon: Option<&Value>) -> Result<Vec<(String, Preset)>, String> {
    let mut out: Vec<(String, Preset)> = Vec::new();
    match tools {
        None => {}
        Some(Value::Object(object)) => {
            for (id, value) in object {
                if tool_name(id).is_none() {
                    return Err(format!("Unknown tool \"{id}\" in the sync file"));
                }
                out.push((id.clone(), tool_preset(value, id)?));
            }
        }
        Some(_) => return Err("The tool presets are malformed".into()),
    }
    if let Some(tenon) = tenon {
        let preset = tool_preset(tenon, "tenon")?;
        match out.iter_mut().find(|(id, _)| id == "tenon") {
            Some(existing) => existing.1 = preset,
            None => out.push(("tenon".into(), preset)),
        }
    }
    Ok(out)
}

fn validate_presets(shared: &str, tools: &[(String, Preset)]) -> Result<(), String> {
    if shared.contains('\0') || tools.iter().any(|(_, tool)| tool.text.contains('\0')) {
        return Err("Presets cannot contain NUL characters".into());
    }
    Ok(())
}

fn valid_skill_name(name: &str) -> bool {
    let length = name.encode_utf16().count();
    (1..=64).contains(&length) && !name.starts_with('.') && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn valid_path(relative: &str) -> bool {
    relative.split('/').all(|part| !part.is_empty() && !part.starts_with('.') && !part.chars().any(|c| c == '\\' || c == ':' || (c as u32) < 0x20 || c as u32 == 0x7f))
}

fn validate_skill(name: &str, skill: &Skill) -> Result<(), String> {
    if !valid_skill_name(name) {
        return Err(format!("\"{name}\" is not a valid skill name"));
    }
    if !skill.contains_key(ENTRY_FILE) {
        return Err(format!("Skill \"{name}\" has no {ENTRY_FILE}"));
    }
    if skill.len() > MAX_FILES {
        return Err(format!("Skill \"{name}\" has more than {MAX_FILES} files"));
    }
    if let Some(bad) = skill.keys().find(|file| !valid_path(file)) {
        return Err(format!("Skill \"{name}\" has an invalid file path \"{bad}\""));
    }
    if skill.values().any(|text| text.contains('\0') || text.len() as u64 > MAX_FILE_BYTES) {
        return Err(format!("Skill \"{name}\" has a file that is not text or is larger than 1 MB"));
    }
    Ok(())
}

fn validate_skills(document: &Document) -> Result<(), String> {
    for (name, skill) in &document.skills {
        validate_skill(name, skill)?;
    }
    if let Some(bad) = referenced_skills(&document.shared_skills, &document.tools).into_iter().find(|name| !valid_skill_name(name)) {
        return Err(format!("\"{bad}\" is not a valid skill name"));
    }
    Ok(())
}

fn skill_library(value: Option<&Value>) -> Result<BTreeMap<String, Skill>, String> {
    let Some(value) = value else { return Ok(BTreeMap::new()) };
    let object = value.as_object().ok_or("The skills are malformed")?;
    let mut out = BTreeMap::new();
    for (name, skill) in object {
        let files = skill.get("files").and_then(Value::as_object).filter(|_| skill.is_object()).ok_or(format!("Skill \"{name}\" is malformed"))?;
        let mut parsed = BTreeMap::new();
        for (file, text) in files {
            parsed.insert(file.clone(), text.as_str().ok_or(format!("Skill \"{name}\" is malformed"))?.to_string());
        }
        out.insert(name.clone(), parsed);
    }
    Ok(out)
}

fn migrate_v4(mut value: Map<String, Value>) -> Map<String, Value> {
    let shared: Vec<Value> = value.get("skills").and_then(Value::as_object).map(|skills| skills.keys().map(|key| json!(key)).collect()).unwrap_or_default();
    let tools: Map<String, Value> = value
        .get("tools")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|(id, tool)| {
            let Value::Object(mut tool) = tool else { return (id, tool) };
            let skills = tool.shift_remove("skills");
            if skills == Some(Value::Bool(false)) {
                tool.insert("skillMode".into(), json!("off"));
            }
            (id, Value::Object(tool))
        })
        .collect();
    value.insert("sharedSkills".into(), Value::Array(shared));
    value.insert("tools".into(), Value::Object(tools));
    value
}

fn integer(value: Option<&Value>) -> Option<i64> {
    let number = value?.as_f64()?;
    (number.fract() == 0.0).then_some(number as i64)
}

fn parse(content: &str) -> Result<Document, String> {
    let raw: Value = serde_json::from_str(content).map_err(|error| format!("The sync file is not valid JSON: {error}"))?;
    let Value::Object(raw) = raw else { return Err("This is not a Harness Sync file".into()) };
    let version = integer(raw.get("version")).filter(|version| *version >= OLDEST_VERSION).ok_or("This is not a Harness Sync file")?;
    if version > VERSION {
        return Err("The sync file was written by a newer version of Harness Sync. Update Tenon.".into());
    }
    let value = if version == 4 { migrate_v4(raw) } else { raw };
    let revision = integer(value.get("revision")).filter(|revision| *revision >= 0);
    let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_string);
    let (Some(revision), Some(updated_at), Some(updated_by), Some(shared)) = (revision, text("updatedAt"), text("updatedBy"), text("shared")) else {
        return Err("The sync file is malformed".into());
    };
    let document = Document {
        revision,
        updated_at,
        updated_by,
        shared,
        tools: tool_presets(value.get("tools"), value.get("tenon"))?,
        shared_skills: string_list(value.get("sharedSkills"), "The shared skill list")?,
        skills: skill_library(value.get("skills"))?,
    };
    validate_presets(&document.shared, &document.tools)?;
    validate_skills(&document)?;
    Ok(document)
}

fn serialize(document: &Document) -> String {
    let mut tools: Vec<&(String, Preset)> = document.tools.iter().filter(|(id, _)| id != "tenon").collect();
    tools.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out = Map::new();
    out.insert("version".into(), json!(VERSION));
    out.insert("revision".into(), json!(document.revision));
    out.insert("updatedAt".into(), json!(document.updated_at));
    out.insert("updatedBy".into(), json!(document.updated_by));
    out.insert("shared".into(), json!(document.shared));
    out.insert("tools".into(), Value::Object(tools.into_iter().map(|(id, preset)| (id.clone(), preset.to_json())).collect()));
    out.insert("sharedSkills".into(), json!(document.shared_skills));
    out.insert("skills".into(), Value::Object(document.skills.iter().map(|(name, files)| (name.clone(), json!({ "files": files }))).collect()));
    if let Some((_, tenon)) = document.tools.iter().find(|(id, _)| id == "tenon") {
        out.insert("tenon".into(), tenon.to_json());
    }
    format!("{}\n", serde_json::to_string_pretty(&Value::Object(out)).expect("sync json"))
}

fn read_sync(file: &str) -> Result<String, String> {
    match read_text(Path::new(file), MAX_SYNC_FILE_BYTES) {
        Ok(Some(text)) => Ok(text),
        Ok(None) => Err("The sync file was not found. Check that Google Drive is running.".into()),
        Err(error) => Err(format!("The sync file {error}")),
    }
}

fn load(file: &str) -> Result<(Document, String), String> {
    let content = read_sync(file)?;
    Ok((parse(&content)?, sha(content.as_bytes())))
}

fn write_document(file: &str, document: &Document) -> Result<(), String> {
    let content = serialize(document);
    if content.len() as u64 > MAX_SYNC_FILE_BYTES {
        return Err("Presets and skills are too large; the sync file is limited to 8 MB".into());
    }
    write_atomic(Path::new(file), &content)
}

fn create(file: &str, shared: String, device: String) -> Result<(), String> {
    if let Ok(Some(existing)) = read_text(Path::new(file), MAX_FILE_BYTES) {
        if parse(&existing).is_ok() {
            return Err("That file is already a sync file. Open it instead.".into());
        }
    }
    let document = Document { revision: 1, updated_at: now_rfc3339(), updated_by: device, shared, tools: Vec::new(), shared_skills: Vec::new(), skills: BTreeMap::new() };
    validate_presets(&document.shared, &document.tools)?;
    write_document(file, &document)
}

fn unique(names: &[String]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    names.iter().filter(|name| seen.insert((*name).clone())).cloned().collect()
}

struct Presets {
    shared: String,
    tools: Vec<(String, Preset)>,
    shared_skills: Vec<String>,
    skill_sources: Vec<(String, String)>,
}

fn save_document(file: &str, expected: i64, presets: &Presets, uploads: BTreeMap<String, Skill>, device: String) -> Result<(), String> {
    validate_presets(&presets.shared, &presets.tools)?;
    let current = load(file)?.0;
    if current.revision != expected {
        return Err(format!("{} changed the presets while you were editing. Your edits were not saved; reload to see their version.", current.updated_by));
    }
    let tools: Vec<(String, Preset)> = presets
        .tools
        .iter()
        .map(|(id, tool)| {
            let clean = Preset {
                mode: tool.mode.clone(),
                text: tool.text.clone(),
                skill_mode: tool.skill_mode.clone().filter(|mode| mode != "shared"),
                skill_extras: unique(&tool.skill_extras),
            };
            (id.clone(), clean)
        })
        .filter(|(_, tool)| !tool.is_default())
        .collect();
    let shared_skills = unique(&presets.shared_skills);
    let referenced = referenced_skills(&shared_skills, &tools);
    let mut library = current.skills.clone();
    library.extend(uploads);
    if let Some(missing) = referenced.iter().find(|name| !library.contains_key(*name)) {
        return Err(format!("The {missing} skill is not in the sync file. Add it from a harness on this computer."));
    }
    let document = Document {
        revision: current.revision + 1,
        updated_at: now_rfc3339(),
        updated_by: device,
        shared: presets.shared.clone(),
        tools,
        shared_skills,
        skills: library.into_iter().filter(|(name, _)| referenced.contains(name)).collect(),
    };
    validate_skills(&document)?;
    write_document(file, &document)
}

fn conflict_copies(file: &str) -> Vec<String> {
    let path = Path::new(file);
    let name = basename(file);
    let stem = path.file_stem().map(|stem| stem.to_string_lossy().to_string()).unwrap_or_default();
    let mut list: Vec<String> = std::fs::read_dir(path.parent().unwrap_or(Path::new(".")))
        .map(|entries| entries.filter_map(|entry| entry.ok().map(|entry| entry.file_name().to_string_lossy().to_string())).collect())
        .unwrap_or_default();
    list.retain(|other| *other != name && other.starts_with(&stem) && other.to_lowercase().ends_with(".json") && (other.contains('(') || other.to_lowercase().contains("conflict")));
    list.sort();
    list
}

fn parse_presets(value: &Value) -> Result<Presets, String> {
    let shared = value.get("shared").and_then(Value::as_str).filter(|_| value.is_object()).ok_or("The presets are malformed")?;
    let (tools, tenon) = match value.get("tools") {
        Some(Value::Object(object)) => {
            let rest: Map<String, Value> = object.iter().filter(|(id, _)| id.as_str() != "tenon").map(|(k, v)| (k.clone(), v.clone())).collect();
            (Some(Value::Object(rest)), object.get("tenon").cloned())
        }
        other => (other.cloned(), None),
    };
    let tools = tool_presets(tools.as_ref(), tenon.as_ref())?;
    let sources = match value.get("skillSources") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(object)) if object.values().all(|tool| find_tool(tool).is_some()) => object.clone(),
        _ => return Err("The skill sources are malformed".into()),
    };
    Ok(Presets {
        shared: shared.into(),
        tools,
        shared_skills: string_list(value.get("sharedSkills"), "The shared skill list")?,
        skill_sources: sources.into_iter().map(|(name, tool)| (name, tool.as_str().unwrap_or_default().to_string())).collect(),
    })
}

fn sorted_files_json(skill: &Skill) -> String {
    serde_json::to_string(skill).expect("skill json")
}

fn skill_hash(skill: &Skill) -> String {
    sha(sorted_files_json(skill).as_bytes())
}

fn skill_description(skill: &Skill) -> String {
    let entry = skill.get(ENTRY_FILE).map(String::as_str).unwrap_or_default();
    let lines: Vec<&str> = entry.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    if lines.first().map(|line| line.trim()) != Some("---") {
        return String::new();
    }
    let end = lines.iter().enumerate().skip(1).find(|(_, line)| line.trim() == "---").map(|(index, _)| index).unwrap_or(lines.len());
    let Some(line) = lines[1..end].iter().find(|line| line.starts_with("description:")) else { return String::new() };
    let value = line["description:".len()..].trim().trim_start_matches(['"', '\'']).trim_end_matches(['"', '\'']);
    let units: Vec<u16> = value.encode_utf16().take(400).collect();
    String::from_utf16_lossy(&units)
}

fn ignored(name: &str) -> bool {
    name.starts_with('.') || name == "__pycache__" || name.ends_with(".pyc")
}

fn list_files(dir: &Path, prefix: &str) -> Result<Vec<String>, String> {
    let mut files = Vec::new();
    let mut entries: Vec<_> = std::fs::read_dir(dir).map_err(|error| io_message(&error))?.filter_map(Result::ok).collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        if ignored(&name) {
            continue;
        }
        let relative = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        let kind = entry.file_type().map_err(|error| io_message(&error))?;
        if kind.is_symlink() {
            return Err(format!("contains a symbolic link ({relative}), so Tenon leaves it alone"));
        }
        if kind.is_dir() {
            files.extend(list_files(&entry.path(), &relative)?);
        } else if kind.is_file() {
            files.push(relative);
        }
    }
    if files.len() > MAX_FILES {
        return Err(format!("has more than {MAX_FILES} files"));
    }
    Ok(files)
}

fn join(dir: &Path, relative: &str) -> PathBuf {
    relative.split('/').fold(dir.to_path_buf(), |path, part| path.join(part))
}

enum Kind {
    Missing,
    Link,
    Dir,
    Other,
}

fn kind(target: &Path) -> Result<Kind, String> {
    match std::fs::symlink_metadata(target) {
        Ok(info) if info.file_type().is_symlink() => Ok(Kind::Link),
        Ok(info) if info.is_dir() => Ok(Kind::Dir),
        Ok(_) => Ok(Kind::Other),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Kind::Missing),
        Err(error) => Err(io_message(&error)),
    }
}

fn read_skill(dir: &Path) -> Result<Option<Skill>, String> {
    match kind(dir)? {
        Kind::Missing => return Ok(None),
        Kind::Link => return Err("is a symbolic link, so Tenon leaves it alone".into()),
        Kind::Other => return Err("is not a folder".into()),
        Kind::Dir => {}
    }
    let mut skill = BTreeMap::new();
    for relative in list_files(dir, "")? {
        let text = read_text(&join(dir, &relative), MAX_FILE_BYTES).map_err(|error| format!("{relative} {error}"))?;
        skill.insert(relative, text.unwrap_or_default());
    }
    Ok(Some(skill))
}

fn write_skill(dir: &Path, skill: &Skill) -> Result<(), String> {
    let existing = match kind(dir)? {
        Kind::Link | Kind::Other => return Err("is not a folder".into()),
        Kind::Dir => list_files(dir, "")?,
        Kind::Missing => Vec::new(),
    };
    for (relative, text) in skill {
        write_atomic(&join(dir, relative), text)?;
    }
    for file in existing.iter().filter(|file| !skill.contains_key(*file)) {
        std::fs::remove_file(join(dir, file)).map_err(|error| io_message(&error))?;
    }
    prune_empty(dir);
    Ok(())
}

fn remove_skill(dir: &Path, skill: &Skill) -> Result<(), String> {
    for file in skill.keys() {
        std::fs::remove_file(join(dir, file)).map_err(|error| io_message(&error))?;
    }
    prune_empty(dir);
    let _ = std::fs::remove_dir(dir);
    Ok(())
}

fn prune_empty(dir: &Path) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            prune_empty(&entry.path());
            let _ = std::fs::remove_dir(entry.path());
        }
    }
}

fn local_skill_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| valid_skill_name(name))
        .collect();
    names.sort();
    names
}

fn back_up_skill(root: &Path, owner: &str, name: &str, skill: &Skill) -> Result<String, String> {
    static LAST: Mutex<u128> = Mutex::new(0);
    let parent = root.join(owner).join(name);
    let stamp = {
        let mut last = LAST.lock().expect("backup lock");
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        *last = now.max(*last + 1);
        *last
    };
    let dir = parent.join(format!("{stamp:0>15}"));
    std::fs::create_dir_all(&dir).map_err(|error| io_message(&error))?;
    for (relative, text) in skill {
        write_atomic(&join(&dir, relative), text)?;
    }
    let mut kept: Vec<String> = std::fs::read_dir(&parent)
        .map_err(|error| io_message(&error))?
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    kept.sort();
    kept.reverse();
    for old in kept.iter().skip(KEPT_BACKUPS) {
        let _ = std::fs::remove_dir_all(parent.join(old));
    }
    Ok(path_string(&dir))
}

#[derive(Clone, Copy, PartialEq)]
enum Write {
    Never,
    KeepOutsideEdits,
    Always,
}

fn line_count(text: &str) -> usize {
    text.split('\n').filter(|line| !line.trim().is_empty()).count()
}

fn apply_instructions(document: Option<&Document>, locations: &Locations, state: &mut State, write: Write) -> Vec<Value> {
    TOOLS
        .iter()
        .map(|(id, name, _)| {
            let file = instructions_file(locations, id);
            let shown = path_string(&file);
            let is_installed = installed(locations, id);
            let mode = document.map(|document| document.preset(id).mode).unwrap_or_else(|| "shared".into());
            let mut status = json!({
                "id": id, "name": name, "installed": is_installed, "path": shown, "exists": false, "lines": 0,
                "mode": mode, "state": "detected", "editedOutside": false,
            });
            let current = match read_text(&file, MAX_FILE_BYTES) {
                Ok(text) => text,
                Err(error) => {
                    status["exists"] = json!(true);
                    status["state"] = json!("error");
                    status["message"] = json!(format!("{shown} {error}"));
                    return status;
                }
            };
            status["exists"] = json!(current.is_some());
            status["lines"] = json!(current.as_deref().map(line_count).unwrap_or(0));
            let Some(document) = document else { return status };
            if !is_installed {
                status["state"] = json!("notInstalled");
                return status;
            }
            let Some(rendered) = render(document, id) else {
                status["state"] = json!("off");
                return status;
            };
            let text = current.clone().unwrap_or_default();
            let applied = state.applied.get(*id).cloned();
            let edited = current.is_some() && text != rendered && applied.as_ref().is_some_and(|applied| *applied != sha(text.as_bytes()));
            if text == rendered {
                state.applied.insert(id.to_string(), sha(rendered.as_bytes()));
                status["state"] = json!("inSync");
                return status;
            }
            if rendered.trim().is_empty() {
                status["editedOutside"] = json!(edited);
                status["state"] = json!("skipped");
                status["message"] = json!("The preset is empty, so this file was left unchanged.");
                return status;
            }
            if write == Write::Never || (write == Write::KeepOutsideEdits && edited) {
                status["editedOutside"] = json!(edited);
                status["state"] = json!("differs");
                return status;
            }
            if let Err(error) = write_atomic(&file, &rendered) {
                status["editedOutside"] = json!(edited);
                status["state"] = json!("error");
                status["message"] = json!(format!("Could not write {shown}: {error}"));
                return status;
            }
            state.applied.insert(id.to_string(), sha(rendered.as_bytes()));
            status["state"] = json!("updated");
            status["exists"] = json!(true);
            status["lines"] = json!(line_count(&rendered));
            status
        })
        .collect()
}

fn capture(document: &Document, locations: &Locations, seed: &str) -> Result<Presets, String> {
    let (seed_id, seed_name, _) = TOOLS.iter().find(|tool| tool.0 == seed).ok_or("Unknown harness")?;
    let read = |id: &str| read_text(&instructions_file(locations, id), MAX_FILE_BYTES).ok().flatten().unwrap_or_default();
    let shared = read(seed_id);
    if shared.trim().is_empty() {
        return Err(format!("{seed_name} has no instructions on this computer"));
    }
    let base = shared.trim_end().to_string();
    let tools = TOOLS
        .iter()
        .map(|(id, _, _)| {
            let existing = document.preset(id);
            let keep = |mode: &str, text: String| Preset { mode: mode.into(), text, ..existing.clone() };
            if id == seed_id {
                return (id.to_string(), keep("shared", String::new()));
            }
            let text = read(id);
            if !installed(locations, id) || existing.mode == "off" || text.trim().is_empty() {
                return (id.to_string(), existing.clone());
            }
            if text.trim_end() == base {
                return (id.to_string(), keep("shared", String::new()));
            }
            match text.strip_prefix(base.as_str()) {
                Some(rest) if rest.starts_with('\n') => (id.to_string(), keep("append", rest.trim_start().to_string())),
                _ => (id.to_string(), keep("custom", text)),
            }
        })
        .collect();
    Ok(Presets { shared, tools, shared_skills: document.shared_skills.clone(), skill_sources: Vec::new() })
}

fn installed_tools(locations: &Locations) -> Vec<&'static str> {
    TOOLS.iter().filter(|tool| installed(locations, tool.0)).map(|tool| tool.0).collect()
}

fn outside_edits(document: &Document, locations: &Locations, state: &State) -> BTreeMap<String, Skill> {
    let mut edits: Vec<(String, Option<Skill>)> = Vec::new();
    for tool in installed_tools(locations) {
        for (name, skill) in skill_set(document, tool).unwrap_or_default() {
            let Ok(Some(copy)) = read_skill(&skills_dir(locations, tool).join(&name)) else { continue };
            let wanted = skill_hash(&skill);
            let current = skill_hash(&copy);
            let applied = state.applied_skills.get(&format!("{tool}/{name}"));
            if current == wanted || applied == Some(&current) {
                continue;
            }
            let safe = applied == Some(&wanted) && validate_skill(&name, &copy).is_ok();
            let index = edits.iter().position(|(other, _)| *other == name);
            let agreed = match index.map(|index| &edits[index].1) {
                None => safe,
                Some(other) => safe && other.as_ref().is_some_and(|other| skill_hash(other) == current),
            };
            let value = agreed.then_some(copy);
            match index {
                Some(index) => edits[index].1 = value,
                None => edits.push((name, value)),
            }
        }
    }
    edits.into_iter().filter_map(|(name, skill)| skill.map(|skill| (name, skill))).collect()
}

fn skill_entry(name: &str, skill: Option<&Skill>, wanted: bool, state: &str, error: Option<String>) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert("name".into(), json!(name));
    out.insert("description".into(), json!(skill.map(skill_description).unwrap_or_default()));
    out.insert("files".into(), json!(skill.map(BTreeMap::len).unwrap_or(0)));
    out.insert("wanted".into(), json!(wanted));
    out.insert("state".into(), json!(state));
    out.insert("editedOutside".into(), json!(false));
    out.insert("autoUpload".into(), json!(false));
    if let Some(error) = error {
        out.insert("message".into(), json!(error));
    }
    out
}

fn apply_skills(document: Option<&Document>, locations: &Locations, state: &mut State, write: Write, backups: &Path) -> Value {
    let library: Vec<Value> = document
        .map(|document| document.skills.iter().map(|(name, skill)| json!({ "name": name, "description": skill_description(skill), "files": skill.len() })).collect())
        .unwrap_or_default();
    let mut written: BTreeSet<String> = state.written_skills.iter().cloned().collect();
    let mut tools = Vec::new();
    for tool in installed_tools(locations) {
        let dir = skills_dir(locations, tool);
        let wanted = document.and_then(|document| skill_set(document, tool));
        let mut found: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
        for name in local_skill_names(&dir) {
            if wanted.as_ref().is_some_and(|wanted| wanted.contains_key(&name)) {
                continue;
            }
            match read_skill(&dir.join(&name)) {
                Err(error) => drop(found.insert(name.clone(), skill_entry(&name, None, false, "error", Some(format!("{name} {error}"))))),
                Ok(Some(skill)) if skill.contains_key(ENTRY_FILE) => drop(found.insert(name.clone(), skill_entry(&name, Some(&skill), false, "local", None))),
                Ok(_) => {}
            }
        }
        for (name, skill) in wanted.clone().unwrap_or_default() {
            let key = format!("{tool}/{name}");
            let target = dir.join(&name);
            let shown = path_string(&target);
            let wanted_hash = skill_hash(&skill);
            let current = match read_skill(&target) {
                Ok(current) => current,
                Err(error) => {
                    found.insert(name.clone(), skill_entry(&name, Some(&skill), true, "error", Some(format!("{shown} {error}"))));
                    continue;
                }
            };
            let current_hash = current.as_ref().map(skill_hash);
            let applied = state.applied_skills.get(&key).cloned();
            let mut result = skill_entry(&name, Some(&skill), true, "inSync", None);
            if current_hash.as_ref() != Some(&wanted_hash) {
                let edited = current_hash.is_some() && applied.is_some() && applied != current_hash;
                result.insert("editedOutside".into(), json!(edited));
                result.insert("autoUpload".into(), json!(edited && applied.as_ref() == Some(&wanted_hash)));
                result.insert("state".into(), json!("differs"));
                let keep = write == Write::KeepOutsideEdits && edited;
                if write != Write::Never && !keep {
                    let unsaved = current.as_ref().filter(|current| !current.is_empty() && applied != current_hash);
                    let saved = match unsaved {
                        Some(unsaved) => back_up_skill(backups, tool, &name, unsaved).map(Some),
                        None => Ok(None),
                    };
                    let outcome = match saved {
                        Err(error) => Err(format!("Could not back up {shown}, so it was left alone: {error}")),
                        Ok(backup) => write_skill(&target, &skill).map(|_| backup).map_err(|error| format!("Could not write {shown}: {error}")),
                    };
                    match outcome {
                        Err(error) => {
                            result.insert("state".into(), json!("error"));
                            result.insert("message".into(), json!(error));
                        }
                        Ok(backup) => {
                            result.insert("state".into(), json!("updated"));
                            result.insert("editedOutside".into(), json!(false));
                            result.insert("autoUpload".into(), json!(false));
                            if let Some(backup) = backup {
                                result.insert("backup".into(), json!(backup));
                            }
                            written.insert(key.clone());
                        }
                    }
                }
            }
            if matches!(result["state"].as_str(), Some("inSync" | "updated")) {
                state.applied_skills.insert(key, wanted_hash);
            }
            found.insert(name, result);
        }
        if let (Some(wanted), true) = (wanted.as_ref(), write != Write::Never) {
            let prefix = format!("{tool}/");
            let gone: Vec<(String, String)> = state
                .applied_skills
                .iter()
                .filter(|(key, _)| key.starts_with(&prefix) && !wanted.contains_key(&key[prefix.len()..]))
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            for (key, applied) in gone {
                let name = key[prefix.len()..].to_string();
                let target = dir.join(&name);
                if written.contains(&key) {
                    if let Ok(Some(copy)) = read_skill(&target) {
                        if skill_hash(&copy) == applied && remove_skill(&target, &copy).is_ok() {
                            found.remove(&name);
                        }
                    }
                }
                state.applied_skills.remove(&key);
                written.remove(&key);
            }
        }
        tools.push(json!({ "tool": tool, "folder": path_string(&dir), "skills": found.into_values().map(Value::Object).collect::<Vec<_>>() }));
    }
    state.written_skills = written.into_iter().collect();
    json!({ "library": library, "tools": tools })
}

pub struct Follow {
    data_dir: PathBuf,
    default_device_name: String,
}

pub struct Config {
    pub locations: Locations,
    pub data_dir: PathBuf,
    pub own_dir: PathBuf,
    pub follow: Option<Follow>,
}

#[derive(Default)]
struct Runtime {
    last_error: Option<String>,
    state_warning: Option<String>,
    last_checked: Option<String>,
    pending: Option<String>,
    app_running: Option<bool>,
}

struct Worker {
    first: bool,
    tick: u64,
    stamp: Option<String>,
    tried: Option<String>,
    seen: HashMap<String, String>,
}

struct Service {
    config: Config,
    runtime: Runtime,
    worker: Worker,
}

impl Service {
    fn state_path(&self) -> PathBuf {
        self.config.data_dir.join("state.json")
    }

    fn backups(&self) -> PathBuf {
        self.config.data_dir.join("backups")
    }

    fn local(&mut self) -> State {
        let (state, warning) = load_state(&self.state_path());
        if warning.is_some() {
            self.runtime.state_warning = warning;
        }
        state
    }

    fn computer_name(&self, state: &State) -> String {
        if let Some(name) = &state.device_name {
            return name.clone();
        }
        if let Some(follow) = self.config.follow.as_ref().filter(|follow| !follow.default_device_name.is_empty()) {
            return follow.default_device_name.clone();
        }
        hostname::get().map(|name| name.to_string_lossy().trim().to_string()).ok().filter(|name| !name.is_empty()).unwrap_or_else(|| "This computer".into())
    }

    fn refresh(&mut self, write: Write) -> Result<Value, String> {
        let mut state = self.local();
        let loaded = state.sync_file.as_ref().map(|file| load(file));
        let document = loaded.as_ref().and_then(|loaded| loaded.as_ref().ok()).map(|(document, _)| document.clone());
        self.runtime.last_error = loaded.as_ref().and_then(|loaded| loaded.as_ref().err()).cloned();
        let tools = apply_instructions(document.as_ref(), &self.config.locations, &mut state, write);
        let skills = apply_skills(document.as_ref(), &self.config.locations, &mut state, write, &self.backups());
        if let (true, Some(Ok((_, hash)))) = (write != Write::Never, loaded.as_ref()) {
            state.last_file_hash = Some(hash.clone());
        }
        save_state(&self.state_path(), &state)?;
        self.runtime.last_checked = Some(now_rfc3339());
        let pending = self.runtime.pending.as_ref().and_then(|file| load(file).ok().map(|(document, _)| json!({ "name": basename(file), "updatedBy": document.updated_by, "updatedAt": document.updated_at })));
        let mut out = Map::new();
        out.insert("deviceName".into(), json!(self.computer_name(&state)));
        if let Some(file) = &state.sync_file {
            out.insert("syncFile".into(), json!({ "path": file, "name": basename(file), "conflictCopies": conflict_copies(file) }));
        }
        if let Some(document) = &document {
            out.insert(
                "document".into(),
                json!({
                    "revision": document.revision, "updatedAt": document.updated_at, "updatedBy": document.updated_by,
                    "shared": document.shared, "tools": document.tools_json(), "sharedSkills": document.shared_skills,
                }),
            );
        }
        if let Some(error) = &self.runtime.last_error {
            out.insert("error".into(), json!(error));
        }
        if let Some(warning) = &self.runtime.state_warning {
            out.insert("warning".into(), json!(warning));
        }
        out.insert("lastChecked".into(), json!(self.runtime.last_checked));
        if self.config.follow.is_some() {
            out.insert("standalone".into(), json!({ "running": self.runtime.app_running == Some(true) }));
        }
        if let Some(pending) = pending {
            out.insert("pending".into(), pending);
        }
        out.insert("tools".into(), Value::Array(tools));
        out.insert("skills".into(), skills);
        Ok(Value::Object(out))
    }

    fn read_skill_sources(&self, presets: &Presets) -> Result<BTreeMap<String, Skill>, String> {
        let mut out = BTreeMap::new();
        for (name, tool) in &presets.skill_sources {
            if tool_name(tool).is_none() {
                return Err("Unknown harness".into());
            }
            if !valid_skill_name(name) {
                return Err(format!("\"{name}\" is not a valid skill name"));
            }
            let dir = skills_dir(&self.config.locations, tool).join(name);
            let shown = path_string(&dir);
            let skill = read_skill(&dir).map_err(|error| format!("{shown} {error}"))?.ok_or(format!("{shown} was not found"))?;
            validate_skill(name, &skill)?;
            out.insert(name.clone(), skill);
        }
        Ok(out)
    }

    fn upload_outside_edits(&mut self, track: bool) -> bool {
        let state = self.local();
        let Some(file) = state.sync_file.clone() else {
            if track {
                self.worker.seen.clear();
            }
            return false;
        };
        let Ok((document, _)) = load(&file) else { return false };
        let found = outside_edits(&document, &self.config.locations, &state);
        let previous = track.then(|| self.worker.seen.clone());
        if track {
            self.worker.seen = found.iter().map(|(name, skill)| (name.clone(), skill_hash(skill))).collect();
        }
        let backups = self.backups();
        let edits: BTreeMap<String, Skill> = found
            .into_iter()
            .filter(|(name, skill)| previous.as_ref().is_none_or(|previous| previous.get(name) == Some(&skill_hash(skill))))
            .filter(|(name, _)| document.skills.get(name).is_some_and(|old| back_up_skill(&backups, "library", name, old).is_ok()))
            .collect();
        if edits.is_empty() {
            return false;
        }
        let presets = Presets { shared: document.shared.clone(), tools: document.tools.clone(), shared_skills: document.shared_skills.clone(), skill_sources: Vec::new() };
        save_document(&file, document.revision, &presets, edits, self.computer_name(&state)).is_ok()
    }

    fn apply_for_user(&mut self) -> Result<Value, String> {
        self.upload_outside_edits(false);
        self.refresh(Write::Always)
    }

    fn connect(&mut self, file: String) -> Result<Value, String> {
        let mut state = self.local();
        state.sync_file = Some(file);
        state.last_file_hash = None;
        save_state(&self.state_path(), &state)?;
        self.refresh(Write::Always)
    }

    fn use_this_computer(&mut self, file: &str, seed: &str, expected: Option<i64>) -> Result<(), String> {
        let current = load(file)?.0;
        let presets = capture(&current, &self.config.locations, seed)?;
        let state = self.local();
        save_document(file, expected.unwrap_or(current.revision), &presets, BTreeMap::new(), self.computer_name(&state))
    }

    fn check(&mut self) -> Option<Value> {
        let state = self.local();
        let Some(file) = state.sync_file.clone() else {
            self.worker.stamp = None;
            return None;
        };
        let full = self.worker.tick % FULL_CHECK_TICKS == 0;
        if full && self.config.follow.is_some() {
            self.runtime.app_running = Some(standalone_running());
        }
        if self.runtime.app_running == Some(true) {
            self.worker.stamp = None;
            self.worker.seen.clear();
            return None;
        }
        if full {
            self.upload_outside_edits(true);
        }
        let stamp = std::fs::symlink_metadata(&file).ok().map(|info| {
            let modified = info.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
            format!("{}:{modified}", info.len())
        });
        if !full && stamp.is_some() && stamp == self.worker.stamp {
            return None;
        }
        self.worker.stamp = None;
        let read = read_sync(&file).map(|content| sha(content.as_bytes()));
        let changed = match &read {
            Ok(hash) => self.worker.first || (self.worker.tried.as_ref() != Some(hash) && (self.runtime.last_error.is_some() || state.last_file_hash.as_ref() != Some(hash))),
            Err(error) => self.runtime.last_error.as_ref() != Some(error),
        };
        let status = if changed { self.refresh(Write::KeepOutsideEdits).ok() } else { None };
        self.worker.tried = read.ok();
        if self.runtime.last_error.is_none() {
            self.worker.stamp = stamp;
        }
        status
    }
}

fn service() -> &'static Mutex<Option<Service>> {
    static SERVICE: OnceLock<Mutex<Option<Service>>> = OnceLock::new();
    SERVICE.get_or_init(|| Mutex::new(None))
}

fn standalone_paths(home: &Path) -> (PathBuf, Vec<PathBuf>) {
    if cfg!(windows) {
        let local = absolute(std::env::var("LOCALAPPDATA").ok()).unwrap_or_else(|| home.join("AppData").join("Local"));
        let programs: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)"].iter().filter_map(|key| absolute(std::env::var(key).ok())).collect();
        let installs = std::iter::once(local.clone()).chain(programs).map(|dir| dir.join("Harness Sync").join(WINDOWS_IMAGE)).collect();
        return (local.join(IDENTIFIER), installs);
    }
    if cfg!(target_os = "macos") {
        let installs = vec![PathBuf::from("/Applications/Harness Sync.app"), home.join("Applications").join("Harness Sync.app")];
        return (home.join("Library").join("Application Support").join(IDENTIFIER), installs);
    }
    let data = absolute(std::env::var("XDG_DATA_HOME").ok()).unwrap_or_else(|| home.join(".local").join("share"));
    (data.join(IDENTIFIER), vec![PathBuf::from("/usr/bin/harness-sync")])
}

fn run_quiet(command: &str, args: &[&str]) -> Option<String> {
    let mut command = std::process::Command::new(command);
    command.args(args).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    crate::platform::hide_console_std(&mut command);
    let mut child = command.spawn().ok()?;
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut out = String::new();
                if let Some(mut stdout) = child.stdout.take() {
                    let _ = std::io::Read::read_to_string(&mut stdout, &mut out);
                }
                return status.success().then_some(out);
            }
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                return None;
            }
        }
    }
}

fn standalone_running() -> bool {
    if cfg!(windows) {
        let filter = format!("IMAGENAME eq {WINDOWS_IMAGE}");
        return run_quiet("tasklist", &["/FI", &filter, "/NH", "/FO", "CSV"]).is_some_and(|out| out.to_lowercase().contains(&format!("\"{WINDOWS_IMAGE}\"")));
    }
    let args: &[&str] = if cfg!(target_os = "macos") { &["-f", "Harness Sync.app/Contents/MacOS/"] } else { &["-x", "harness-sync"] };
    run_quiet("pgrep", args).is_some()
}

fn standalone_device_name() -> String {
    ["COMPUTERNAME", "HOSTNAME"].iter().filter_map(|key| std::env::var(key).ok()).map(|name| name.trim().to_string()).find(|name| !name.is_empty()).unwrap_or_else(|| "This computer".into())
}

fn adopt_state(own_dir: &Path, app_dir: &Path) {
    let app_file = app_dir.join("state.json");
    let (app, _) = load_state(&app_file);
    if app.sync_file.is_some() {
        return;
    }
    let (own, _) = load_state(&own_dir.join("state.json"));
    if own.sync_file.is_none() {
        return;
    }
    let device_name = app.device_name.or(own.device_name.clone());
    let _ = save_state(&app_file, &State { device_name, ..own });
}

pub fn config(user_data: &Path, home: &Path, packaged: bool) -> Config {
    let sandbox = if packaged { None } else { std::env::var("TENON_HARNESS_SYNC_SANDBOX").ok().filter(|value| !value.is_empty()) };
    let own_dir = match &sandbox {
        Some(sandbox) => PathBuf::from(sandbox).join("app-data"),
        None => user_data.join("harness-sync"),
    };
    let follow = if sandbox.is_some() {
        None
    } else {
        let (data_dir, installs) = standalone_paths(home);
        let present = std::iter::once(&data_dir).chain(installs.iter()).any(|target| target.exists());
        present.then(|| Follow { data_dir, default_device_name: standalone_device_name() })
    };
    let locations = match &sandbox {
        Some(sandbox) => sandboxed_locations(PathBuf::from(sandbox).join("home")),
        None => locations_from_env(home.to_path_buf()),
    };
    Config { locations, data_dir: follow.as_ref().map(|follow| follow.data_dir.clone()).unwrap_or_else(|| own_dir.clone()), own_dir, follow }
}

async fn gate<T: Send + 'static>(work: impl FnOnce(&mut Service) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = service().lock().expect("harness sync lock");
        let service = guard.as_mut().ok_or("Harness sync is not running")?;
        work(service)
    })
    .await
    .map_err(|error| error.to_string())?
}

pub fn start(config: Config, changed: impl Fn(Value) + Send + Sync + 'static) {
    std::thread::spawn(move || {
        if let Some(follow) = &config.follow {
            adopt_state(&config.own_dir, &follow.data_dir);
        }
        *service().lock().expect("harness sync lock") = Some(Service {
            config,
            runtime: Runtime::default(),
            worker: Worker { first: true, tick: 0, stamp: None, tried: None, seen: HashMap::new() },
        });
        loop {
            let status = {
                let mut guard = service().lock().expect("harness sync lock");
                let Some(service) = guard.as_mut() else { return };
                let status = service.check();
                service.worker.first = false;
                service.worker.tick += 1;
                status
            };
            if let Some(status) = status {
                let tools = status["tools"].as_array().into_iter().flatten().filter(|item| item["state"] == "updated").count();
                let skills: BTreeSet<String> = status["skills"]["tools"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .flat_map(|tool| tool["skills"].as_array().cloned().unwrap_or_default())
                    .filter(|skill| skill["state"] == "updated")
                    .filter_map(|skill| skill["name"].as_str().map(str::to_string))
                    .collect();
                let from = status["document"]["updatedBy"].as_str().map(str::to_string);
                let remote = from.as_ref().is_some_and(|from| status["deviceName"].as_str() != Some(from)) && tools + skills.len() > 0;
                changed(if remote { json!({ "from": from, "tools": tools, "skills": skills.len() }) } else { Value::Null });
            }
            std::thread::sleep(CHECK_INTERVAL);
        }
    });
}

pub fn stop() {
    if let Ok(mut guard) = service().try_lock() {
        *guard = None;
    }
}

fn settle(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => json!({ "value": value }),
        Err(error) => json!({ "error": error }),
    }
}

fn seed_tool(value: &Value) -> Result<Option<String>, String> {
    if value.is_null() {
        return Ok(None);
    }
    find_tool(value).map(|tool| Some(tool.0.to_string())).ok_or_else(|| "Unknown harness".into())
}

pub enum Picker {
    New,
    Existing,
}

pub async fn handle<F, Fut>(channel: &str, args: &[Value], pick: F) -> Option<Value>
where
    F: FnOnce(Picker) -> Fut,
    Fut: std::future::Future<Output = Option<String>>,
{
    let first = args.first().cloned().unwrap_or(Value::Null);
    let second = args.get(1).cloned().unwrap_or(Value::Null);
    let result = match channel {
        "harness-sync-status" => gate(|service| service.refresh(Write::Never)).await,
        "harness-sync-now" => gate(Service::apply_for_user).await,
        "harness-sync-read-tool" => match find_tool(&first) {
            None => Err("Unknown harness".into()),
            Some(tool) => {
                let id = tool.0;
                gate(move |service| {
                    let file = instructions_file(&service.config.locations, id);
                    read_text(&file, MAX_FILE_BYTES).map(|text| json!(text.unwrap_or_default())).map_err(|error| format!("{} {error}", path_string(&file)))
                })
                .await
            }
        },
        "harness-sync-create" => match seed_tool(&first) {
            Err(error) => Err(error),
            Ok(seed) => match pick(Picker::New).await {
                None => Ok(Value::Null),
                Some(file) => {
                    gate(move |service| {
                        let shared = match &seed {
                            Some(seed) => read_text(&instructions_file(&service.config.locations, seed), MAX_FILE_BYTES)?.unwrap_or_default(),
                            None => String::new(),
                        };
                        let state = service.local();
                        create(&file, shared, service.computer_name(&state))?;
                        service.connect(file)
                    })
                    .await
                }
            },
        },
        "harness-sync-open" => match pick(Picker::Existing).await {
            None => Ok(Value::Null),
            Some(file) => match load(&file) {
                Err(error) => Err(error),
                Ok(_) => {
                    gate(move |service| {
                        service.runtime.pending = Some(file);
                        service.refresh(Write::Never)
                    })
                    .await
                }
            },
        },
        "harness-sync-join" => {
            gate(move |service| {
                let file = service.runtime.pending.clone().ok_or("Choose a sync file first")?;
                if let Some(seed) = seed_tool(&first)? {
                    service.use_this_computer(&file, &seed, None)?;
                }
                service.runtime.pending = None;
                service.connect(file)
            })
            .await
        }
        "harness-sync-cancel-join" => {
            gate(|service| {
                service.runtime.pending = None;
                service.refresh(Write::Never)
            })
            .await
        }
        "harness-sync-use-this-computer" => {
            gate(move |service| {
                let file = service.local().sync_file.ok_or("Connect a sync file first")?;
                let revision = second.as_f64().ok_or("The revision is missing")?;
                let seed = find_tool(&first).ok_or("Unknown harness")?.0;
                service.use_this_computer(&file, seed, Some(revision as i64))?;
                service.refresh(Write::Always)
            })
            .await
        }
        "harness-sync-disconnect" => {
            gate(|service| {
                let mut state = service.local();
                state.sync_file = None;
                state.last_file_hash = None;
                save_state(&service.state_path(), &state)?;
                service.refresh(Write::Never)
            })
            .await
        }
        "harness-sync-save" => {
            gate(move |service| {
                let presets = parse_presets(&first)?;
                let revision = second.as_f64().ok_or("The revision is missing")?;
                let state = service.local();
                let file = state.sync_file.clone().ok_or("Connect a sync file first")?;
                let uploads = service.read_skill_sources(&presets)?;
                save_document(&file, revision as i64, &presets, uploads, service.computer_name(&state))?;
                service.apply_for_user()
            })
            .await
        }
        "harness-sync-set-device-name" => {
            gate(move |service| {
                let name = first.as_str().map(str::trim).unwrap_or_default().to_string();
                if name.is_empty() || name.chars().count() > 64 {
                    return Err("Use a name between 1 and 64 characters".into());
                }
                let mut state = service.local();
                state.device_name = Some(name);
                save_state(&service.state_path(), &state)?;
                service.refresh(Write::Never)
            })
            .await
        }
        _ => return None,
    };
    Some(settle(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tenon-harness-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn renders_presets_by_mode() {
        let mut document = parse(r#"{"version":5,"revision":1,"updatedAt":"t","updatedBy":"a","shared":"base","tools":{"codex":{"mode":"append","text":"extra"},"claude":{"mode":"off","text":""}}}"#).unwrap();
        assert_eq!(render(&document, "codex").unwrap(), "base\n\nextra\n");
        assert_eq!(render(&document, "claude"), None);
        assert_eq!(render(&document, "opencode").unwrap(), "base\n");
        document.shared = String::new();
        assert_eq!(render(&document, "codex").unwrap(), "extra\n");
    }

    #[test]
    fn migrates_v4_and_serializes_sorted() {
        let document = parse(r#"{"version":4,"revision":2,"updatedAt":"t","updatedBy":"a","shared":"","tools":{"codex":{"mode":"shared","text":"","skills":false}},"skills":{"b":{"files":{"SKILL.md":"x"}},"a":{"files":{"SKILL.md":"y"}}}}"#).unwrap();
        assert_eq!(document.shared_skills, vec!["b", "a"]);
        assert_eq!(document.preset("codex").skill_mode.as_deref(), Some("off"));
        let text = serialize(&document);
        assert!(text.ends_with("}\n"));
        assert!(text.find("\"a\"").unwrap() < text.find("\"b\"").unwrap());
        assert!(parse(&text).is_ok());
    }

    #[test]
    fn rejects_bad_files() {
        assert_eq!(parse(r#"{"version":2}"#).err().unwrap(), "This is not a Harness Sync file");
        assert_eq!(parse(r#"{"version":6}"#).err().unwrap(), "The sync file was written by a newer version of Harness Sync. Update Tenon.");
        assert_eq!(parse(r#"{"version":5,"revision":1,"updatedAt":"t","updatedBy":"a","shared":"","tools":{"x":{"mode":"shared"}}}"#).err().unwrap(), "Unknown tool \"x\" in the sync file");
    }

    #[test]
    fn hashes_skills_like_json_stringify() {
        let skill: Skill = [("b.md".to_string(), "x\n\"q\"".to_string()), ("SKILL.md".to_string(), "é".to_string())].into_iter().collect();
        assert_eq!(sorted_files_json(&skill), "{\"SKILL.md\":\"é\",\"b.md\":\"x\\n\\\"q\\\"\"}");
    }

    #[test]
    fn describes_skills() {
        let skill: Skill = [("SKILL.md".to_string(), "---\nname: a\ndescription: \"Does things\"\n---\nbody".to_string())].into_iter().collect();
        assert_eq!(skill_description(&skill), "Does things");
    }

    #[test]
    fn applies_and_saves_against_revisions() {
        let root = temp();
        let locations = sandboxed_locations(root.join("home"));
        let file = root.join("sync.json").to_string_lossy().to_string();
        create(&file, "hello".into(), "me".into()).unwrap();
        assert_eq!(create(&file, String::new(), "me".into()).unwrap_err(), "That file is already a sync file. Open it instead.");
        let (document, _) = load(&file).unwrap();
        let mut state = State::default();
        let statuses = apply_instructions(Some(&document), &locations, &mut state, Write::Always);
        let tenon = statuses.iter().find(|status| status["id"] == "tenon").unwrap();
        assert_eq!(tenon["state"], "updated");
        assert_eq!(std::fs::read_to_string(instructions_file(&locations, "tenon")).unwrap(), "hello\n");
        let presets = Presets { shared: "next".into(), tools: Vec::new(), shared_skills: Vec::new(), skill_sources: Vec::new() };
        save_document(&file, 1, &presets, BTreeMap::new(), "me".into()).unwrap();
        let stale = save_document(&file, 1, &presets, BTreeMap::new(), "other".into()).unwrap_err();
        assert!(stale.starts_with("me changed the presets"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn writes_and_backs_up_skills() {
        let root = temp();
        let skill: Skill = [("SKILL.md".to_string(), "a".to_string()), ("refs/x.md".to_string(), "b".to_string())].into_iter().collect();
        let dir = root.join("skills").join("demo");
        write_skill(&dir, &skill).unwrap();
        assert_eq!(read_skill(&dir).unwrap().unwrap(), skill);
        let smaller: Skill = [("SKILL.md".to_string(), "c".to_string())].into_iter().collect();
        write_skill(&dir, &smaller).unwrap();
        assert!(!dir.join("refs").exists());
        for _ in 0..7 {
            back_up_skill(&root.join("backups"), "codex", "demo", &smaller).unwrap();
        }
        assert_eq!(std::fs::read_dir(root.join("backups").join("codex").join("demo")).unwrap().count(), KEPT_BACKUPS);
        let _ = std::fs::remove_dir_all(root);
    }
}
