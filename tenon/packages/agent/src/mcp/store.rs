use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::PathBuf;

use serde_json::{Map, Value};

use super::shape;

pub struct Store {
    file: PathBuf,
}

impl Store {
    pub fn new(file: PathBuf) -> Self {
        Self { file }
    }

    fn lock(&self) -> io::Result<File> {
        if let Some(folder) = self.file.parent() {
            fs::create_dir_all(folder)?;
        }
        let mut path = self.file.clone().into_os_string();
        path.push(".lock");
        let mut options = OpenOptions::new();
        let file = options.create(true).append(true).open(path)?;
        file.lock()?;
        Ok(file)
    }

    fn read(&self) -> Map<String, Value> {
        let source = fs::read_to_string(&self.file).unwrap_or_default();
        let entries = tenon_engine::llm::parse(&source);
        match entries.and_then(|entries| shape::STORED.read(&entries)) {
            Some(Value::Object(entries)) => entries,
            _ => Map::new(),
        }
    }

    fn write(&self, entries: Map<String, Value>) -> io::Result<()> {
        let mut options = OpenOptions::new();
        options.create(true).truncate(false).write(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&self.file)?;
        #[cfg(unix)]
        file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
        file.set_len(0)?;
        file.write_all(format!("{:#}", Value::Object(entries)).as_bytes())
    }

    pub fn change(&self, change: impl FnOnce(&mut Map<String, Value>)) -> io::Result<()> {
        let _held = self.lock()?;
        let mut entries = self.read();
        change(&mut entries);
        self.write(entries)
    }

    pub fn get(&self, name: &str) -> Option<Value> {
        let _held = self.lock().ok()?;
        self.read().remove(name)
    }

    pub fn get_for(&self, name: &str, url: &str) -> Option<Value> {
        let entry = self.get(name)?;
        (!url.is_empty() && entry["serverUrl"] == url).then_some(entry)
    }

    pub fn set(&self, name: &str, entry: Value) -> io::Result<()> {
        self.change(|entries| {
            entries.insert(name.to_owned(), entry);
        })
    }

    pub fn remove(&self, name: &str) -> io::Result<()> {
        self.change(|entries| {
            entries.shift_remove(name);
        })
    }

    pub fn put(&self, name: &str, field: &str, value: Value, url: Option<&str>) -> io::Result<()> {
        self.change(|entries| {
            let entry = entries.entry(name).or_insert_with(|| Map::new().into());
            entry[field] = value;
            if let Some(url) = url {
                entry["serverUrl"] = url.into();
            }
        })
    }

    pub fn clear(&self, name: &str, field: &str) -> io::Result<()> {
        if self.get(name).is_none() {
            return Ok(());
        }
        self.change(|entries| {
            if let Some(entry) = entries.get_mut(name).and_then(Value::as_object_mut) {
                entry.shift_remove(field);
            }
        })
    }
}
