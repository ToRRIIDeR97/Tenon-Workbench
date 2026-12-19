use crate::identity::paths;
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

pub const SETTINGS_STORE: &str = "tenon.settings";
pub const DEFAULT_SERVER_URL_KEY: &str = "defaultServerUrl";
pub const VAULT_FOLDER_KEY: &str = "vaultFolder";
pub const FIRST_LAUNCH_ONBOARDING_COMPLETE_KEY: &str = "firstLaunchOnboardingComplete";
pub const OLD_LAYOUT_ELIGIBLE_KEY: &str = "oldLayoutEligible";
pub const WSL_SERVERS_KEY: &str = "wslServers";
pub const PINCH_ZOOM_ENABLED_KEY: &str = "pinchZoomEnabled";
pub const WINDOW_IDS_KEY: &str = "windowIds";

const EMPTY_STORE_MAX_BYTES: u64 = 128;
const DRAFT_RETENTION: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const DRAFT_KEEP_RECENT: usize = 100;

pub type Data = Map<String, Value>;

fn store_path(name: &str) -> PathBuf {
    paths().user_data.join(name)
}

pub fn read_file(name: &str) -> Data {
    fs::read_to_string(store_path(name))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default()
}

pub fn write_file(name: &str, data: &Data) -> std::io::Result<()> {
    let path = store_path(name);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let text = to_tab_json(&Value::Object(data.clone()));
    let temp = path.with_file_name(format!(".{name}.{}.tmp", std::process::id()));
    fs::write(&temp, text)?;
    fs::rename(&temp, &path)
}

fn to_tab_json(value: &Value) -> String {
    let mut buffer = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(b"\t");
    let mut serializer = serde_json::Serializer::with_formatter(&mut buffer, formatter);
    serde::Serialize::serialize(value, &mut serializer).expect("serialising JSON values never fails");
    String::from_utf8(buffer).unwrap_or_default()
}

pub struct Settings {
    cache: Mutex<HashMap<String, Data>>,
}

pub fn settings() -> &'static Settings {
    static SETTINGS: OnceLock<Settings> = OnceLock::new();
    SETTINGS.get_or_init(|| Settings { cache: Mutex::new(HashMap::new()) })
}

impl Settings {
    fn with<T>(&self, name: &str, f: impl FnOnce(&mut Data) -> T) -> T {
        let mut cache = self.cache.lock().expect("settings lock");
        let data = cache.entry(name.to_string()).or_insert_with(|| read_file(name));
        f(data)
    }

    pub fn get(&self, key: &str) -> Option<Value> {
        self.get_in(SETTINGS_STORE, key)
    }

    pub fn set(&self, key: &str, value: Value) {
        self.set_in(SETTINGS_STORE, key, value)
    }

    pub fn delete(&self, key: &str) {
        self.delete_in(SETTINGS_STORE, key)
    }

    pub fn get_in(&self, name: &str, key: &str) -> Option<Value> {
        self.with(name, |data| data.get(key).cloned())
    }

    pub fn set_in(&self, name: &str, key: &str, value: Value) {
        self.with(name, |data| {
            data.insert(key.to_string(), value);
            let _ = write_file(name, data);
        })
    }

    pub fn delete_in(&self, name: &str, key: &str) {
        self.with(name, |data| {
            data.remove(key);
            let _ = write_file(name, data);
        })
    }

    pub fn clear_in(&self, name: &str) {
        self.with(name, |data| {
            data.clear();
            let _ = write_file(name, data);
        })
    }

    pub fn has_in(&self, name: &str, key: &str) -> bool {
        self.with(name, |data| data.contains_key(key))
    }

    pub fn get_string(&self, key: &str) -> Option<String> {
        self.get(key).and_then(|value| value.as_str().map(str::to_string))
    }

    fn forget(&self, name: &str) {
        self.cache.lock().expect("settings lock").remove(name);
    }
}

pub struct RendererStore {
    loaded: Mutex<HashMap<String, Data>>,
    dirty: Mutex<HashSet<String>>,
    scheduled: Mutex<bool>,
}

pub fn renderer_store() -> &'static Arc<RendererStore> {
    static STORE: OnceLock<Arc<RendererStore>> = OnceLock::new();
    STORE.get_or_init(|| {
        Arc::new(RendererStore {
            loaded: Mutex::new(HashMap::new()),
            dirty: Mutex::new(HashSet::new()),
            scheduled: Mutex::new(false),
        })
    })
}

impl RendererStore {
    fn data<T>(&self, name: &str, f: impl FnOnce(&mut Data) -> T) -> T {
        let mut loaded = self.loaded.lock().expect("renderer store lock");
        let data = loaded.entry(name.to_string()).or_insert_with(|| read_file(name));
        f(data)
    }

    pub fn get(&self, name: &str, key: &str) -> Option<Value> {
        self.data(name, |data| data.get(key).cloned())
    }

    pub fn keys(&self, name: &str) -> Vec<String> {
        self.data(name, |data| data.keys().cloned().collect())
    }

    pub fn set(self: &Arc<Self>, name: &str, key: &str, value: Value) {
        self.data(name, |data| {
            data.insert(key.to_string(), value);
        });
        self.dirty.lock().expect("renderer store lock").insert(name.to_string());
        let mut scheduled = self.scheduled.lock().expect("renderer store lock");
        if *scheduled {
            return;
        }
        *scheduled = true;
        let store = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            *store.scheduled.lock().expect("renderer store lock") = false;
            store.flush();
        });
    }

    pub fn delete(&self, name: &str, key: &str) {
        self.data(name, |data| {
            data.remove(key);
        });
        self.dirty.lock().expect("renderer store lock").insert(name.to_string());
        self.flush_one(name);
    }

    pub fn clear(&self, name: &str) {
        self.loaded.lock().expect("renderer store lock").insert(name.to_string(), Data::new());
        self.dirty.lock().expect("renderer store lock").insert(name.to_string());
        self.flush_one(name);
    }

    pub fn flush(&self) {
        let names: Vec<String> = self.dirty.lock().expect("renderer store lock").drain().collect();
        for name in names {
            self.write(&name);
        }
    }

    fn flush_one(&self, name: &str) {
        if self.dirty.lock().expect("renderer store lock").remove(name) {
            self.write(name);
        }
    }

    fn write(&self, name: &str) {
        let data = self.loaded.lock().expect("renderer store lock").get(name).cloned();
        if let Some(data) = data {
            let _ = write_file(name, &data);
            settings().forget(name);
        }
    }

    pub fn forget(&self, name: &str) {
        self.loaded.lock().expect("renderer store lock").remove(name);
        self.dirty.lock().expect("renderer store lock").remove(name);
    }
}

pub fn assert_store_name(name: &str) -> Result<(), String> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| Regex::new(r"^(default|tenon\.[A-Za-z0-9][A-Za-z0-9._-]*)\.dat$").unwrap());
    if pattern.is_match(name) {
        Ok(())
    } else {
        Err("Invalid store name".to_string())
    }
}

pub fn assert_store_key(key: &str) -> Result<(), String> {
    if key.is_empty() || key == "__proto__" || key == "constructor" || key == "prototype" {
        return Err("Invalid store key".to_string());
    }
    Ok(())
}

pub fn remove_store_file(name: &str) {
    renderer_store().forget(name);
    settings().forget(name);
    let _ = fs::remove_file(store_path(name));
}

pub fn remove_store_file_if_empty(name: &str) {
    if delete_store_file_if_empty(&paths().user_data, name) {
        renderer_store().forget(name);
        settings().forget(name);
    }
}

#[derive(PartialEq, Eq, Clone, Copy)]
enum StoreKind {
    Draft,
    Workspace,
}

fn store_kind(name: &str) -> Option<StoreKind> {
    static DRAFT: OnceLock<Regex> = OnceLock::new();
    static WORKSPACE: OnceLock<Regex> = OnceLock::new();
    if DRAFT.get_or_init(|| Regex::new(r"^tenon\.draft\..+\.dat$").unwrap()).is_match(name) {
        return Some(StoreKind::Draft);
    }
    if WORKSPACE.get_or_init(|| Regex::new(r"^tenon\.workspace\..+\.dat$").unwrap()).is_match(name) {
        return Some(StoreKind::Workspace);
    }
    None
}

fn is_empty_store(file: &Path, size: u64) -> bool {
    if size > EMPTY_STORE_MAX_BYTES {
        return false;
    }
    let Ok(raw) = fs::read_to_string(file) else { return false };
    if raw.trim().is_empty() {
        return true;
    }
    matches!(serde_json::from_str::<Value>(&raw), Ok(Value::Object(map)) if map.is_empty())
}

pub fn delete_store_file_if_empty(user_data: &Path, name: &str) -> bool {
    if store_kind(name).is_none() {
        return false;
    }
    let file = user_data.join(name);
    let Ok(meta) = fs::metadata(&file) else { return false };
    if !meta.is_file() || !is_empty_store(&file, meta.len()) {
        return false;
    }
    fs::remove_file(file).is_ok()
}

pub struct Cleanup {
    pub scanned: usize,
    pub deleted: Vec<String>,
}

pub fn cleanup_store_files(user_data: &Path, now: SystemTime) -> Cleanup {
    struct Candidate {
        name: String,
        path: PathBuf,
        kind: StoreKind,
        modified: SystemTime,
        empty: bool,
    }
    let candidates: Vec<Candidate> = fs::read_dir(user_data)
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|entry| {
                    let name = entry.file_name().to_string_lossy().to_string();
                    let kind = store_kind(&name)?;
                    let meta = entry.metadata().ok().filter(|meta| meta.is_file())?;
                    let path = entry.path();
                    Some(Candidate {
                        empty: is_empty_store(&path, meta.len()),
                        modified: meta.modified().unwrap_or(now),
                        name,
                        path,
                        kind,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let mut stale: HashSet<usize> = HashSet::new();
    for (index, candidate) in candidates.iter().enumerate() {
        let old = now.duration_since(candidate.modified).map(|age| age > DRAFT_RETENTION).unwrap_or(false);
        if candidate.empty || (candidate.kind == StoreKind::Draft && old) {
            stale.insert(index);
        }
    }
    let mut drafts: Vec<usize> = (0..candidates.len())
        .filter(|&index| candidates[index].kind == StoreKind::Draft && !candidates[index].empty)
        .collect();
    drafts.sort_by(|&a, &b| candidates[b].modified.cmp(&candidates[a].modified));
    stale.extend(drafts.into_iter().skip(DRAFT_KEEP_RECENT));
    let deleted = stale
        .into_iter()
        .filter_map(|index| fs::remove_file(&candidates[index].path).ok().map(|_| candidates[index].name.clone()))
        .collect();
    Cleanup { scanned: candidates.len(), deleted }
}

pub fn rename_legacy_store_files(user_data: &Path) -> std::io::Result<Vec<String>> {
    let pattern = Regex::new(r"^opencode\.(settings|updater|.+\.dat)$").unwrap();
    let mut renamed = Vec::new();
    if !user_data.exists() {
        return Ok(renamed);
    }
    for entry in fs::read_dir(user_data)? {
        let name = entry?.file_name().to_string_lossy().to_string();
        if !pattern.is_match(&name) {
            continue;
        }
        let target = format!("tenon.{}", &name["opencode.".len()..]);
        if user_data.join(&target).exists() {
            continue;
        }
        fs::rename(user_data.join(&name), user_data.join(&target))?;
        renamed.push(target);
    }
    Ok(renamed)
}

pub fn has_existing_app_state(user_data: &Path) -> bool {
    let window_state = Regex::new(r"^window-state-.+\.json$").unwrap();
    fs::read_dir(user_data)
        .map(|entries| {
            entries.flatten().any(|entry| {
                let name = entry.file_name().to_string_lossy().to_string();
                name == "tenon.settings"
                    || name == "opencode.settings"
                    || name.ends_with(".dat")
                    || window_state.is_match(&name)
                    || (name == "opencode" && entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
            })
        })
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_store_names_and_keys() {
        assert!(assert_store_name("default.dat").is_ok());
        assert!(assert_store_name("tenon.global.dat").is_ok());
        assert!(assert_store_name("../etc.dat").is_err());
        assert!(assert_store_name("tenon.settings").is_err());
        assert!(assert_store_key("__proto__").is_err());
        assert!(assert_store_key("").is_err());
        assert!(assert_store_key("language").is_ok());
    }

    #[test]
    fn deletes_empty_and_excess_draft_stores() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("tenon.draft.a.dat"), "{}").unwrap();
        fs::write(dir.path().join("tenon.draft.b.dat"), "{\"x\":1}").unwrap();
        fs::write(dir.path().join("tenon.workspace.c.dat"), "  ").unwrap();
        fs::write(dir.path().join("tenon.global.dat"), "{}").unwrap();
        let result = cleanup_store_files(dir.path(), SystemTime::now());
        assert_eq!(result.scanned, 3);
        let mut deleted = result.deleted;
        deleted.sort();
        assert_eq!(deleted, vec!["tenon.draft.a.dat", "tenon.workspace.c.dat"]);
        assert!(dir.path().join("tenon.global.dat").exists());
    }

    #[test]
    fn renames_pre_rename_store_files_without_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("opencode.settings"), "{}").unwrap();
        fs::write(dir.path().join("opencode.global.dat"), "{}").unwrap();
        fs::write(dir.path().join("tenon.global.dat"), "{\"keep\":true}").unwrap();
        let renamed = rename_legacy_store_files(dir.path()).unwrap();
        assert_eq!(renamed, vec!["tenon.settings"]);
        assert!(dir.path().join("opencode.global.dat").exists());
    }

    #[test]
    fn writes_tab_indented_json_like_electron_store() {
        let mut data = Data::new();
        data.insert("a".into(), Value::from(1));
        assert_eq!(to_tab_json(&Value::Object(data)), "{\n\t\"a\": 1\n}");
    }
}
