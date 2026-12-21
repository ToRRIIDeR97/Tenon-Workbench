use std::sync::{Arc, Mutex, MutexGuard};

use napi::bindgen_prelude::{AsyncTask, Buffer};
use napi::{Env, JsObject, JsString, JsUnknown, Task};
use napi_derive::napi;
use tenon_engine::collate;
use tenon_engine::json;
use tenon_engine::knowledge::vault_files::{self, Entry, Kind, Scanned};
use tenon_engine::knowledge::vault_index::{Hit, Index, Refresh};
use tenon_engine::knowledge::vault_pages::{
    self, ByFolder, Effects, Move, Projects, Target, Write,
};
use tenon_engine::knowledge::vault_project;
use tenon_engine::planner::card;
use tenon_engine::planner::cards::{Cards, Found};
use tenon_engine::planner::store::StoreError;
use tenon_engine::yaml::value::encode_units;

use crate::wiki::{string, units};

#[napi]
pub struct VaultIndex {
    inner: Arc<Mutex<Index>>,
}

fn locked(index: &Mutex<Index>) -> MutexGuard<'_, Index> {
    index
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn strings(env: &Env, values: &[Vec<u16>]) -> napi::Result<JsObject> {
    let mut array = env.create_array_with_length(values.len())?;
    for (at, value) in values.iter().enumerate() {
        array.set_element(at as u32, string(env, value)?)?;
    }
    Ok(array)
}

fn hits(env: &Env, found: Vec<Hit>) -> napi::Result<JsObject> {
    let mut array = env.create_array_with_length(found.len())?;
    for (at, hit) in found.into_iter().enumerate() {
        let mut item = env.create_object()?;
        item.set_named_property("stamp", env.create_uint32(hit.stamp)?)?;
        item.set_named_property("snippet", string(env, &hit.snippet)?)?;
        array.set_element(at as u32, item)?;
    }
    Ok(array)
}

#[napi]
impl VaultIndex {
    #[napi(constructor)]
    pub fn new(directory: String) -> Self {
        VaultIndex {
            inner: Arc::new(Mutex::new(Index::new(&directory))),
        }
    }

    #[napi(ts_return_type = "string[]")]
    pub fn folders(&self, env: Env) -> napi::Result<JsObject> {
        strings(&env, &locked(&self.inner).folders())
    }

    #[napi(ts_return_type = "Promise<VaultRefresh>")]
    pub fn refresh(&self, owners: Vec<JsString>) -> napi::Result<AsyncTask<RefreshTask>> {
        let flat = owners
            .into_iter()
            .map(units)
            .collect::<napi::Result<Vec<_>>>()?;
        let owners = flat
            .chunks_exact(2)
            .map(|pair| (pair[0].clone(), pair[1].clone()))
            .collect();
        Ok(AsyncTask::new(RefreshTask {
            index: self.inner.clone(),
            owners,
        }))
    }

    #[napi]
    pub fn list(&self, project: Option<JsString>, query: JsString) -> napi::Result<Vec<u32>> {
        let project = project.map(units).transpose()?;
        Ok(locked(&self.inner).list(project.as_deref(), &units(query)?))
    }

    #[napi(ts_return_type = "{ stamp: number; snippet: string }[]")]
    pub fn search(&self, env: Env, needle: JsString, limit: u32) -> napi::Result<JsObject> {
        let found = locked(&self.inner).search(&units(needle)?, limit as usize);
        hits(&env, found)
    }

    #[napi(ts_return_type = "{ stamp: number; snippet: string }[]")]
    pub fn backlinks(
        &self,
        env: Env,
        keys: Vec<JsString>,
        exclude: JsString,
    ) -> napi::Result<JsObject> {
        let keys = keys
            .into_iter()
            .map(units)
            .collect::<napi::Result<Vec<_>>>()?;
        let found = locked(&self.inner).linking(&keys, &units(exclude)?);
        hits(&env, found)
    }

    #[napi]
    pub fn forget(&self, path: JsString) -> napi::Result<()> {
        locked(&self.inner).forget(&units(path)?);
        Ok(())
    }
}

pub struct RefreshTask {
    index: Arc<Mutex<Index>>,
    owners: Vec<(Vec<u16>, Vec<u16>)>,
}

impl Task for RefreshTask {
    type Output = Refresh;
    type JsValue = JsObject;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(locked(&self.index).refresh(&self.owners))
    }

    fn resolve(&mut self, env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        let mut result = env.create_object()?;
        result.set_named_property("changed", env.get_boolean(output.changed)?)?;
        let mut live = env.create_array_with_length(output.live.len())?;
        for (at, stamp) in output.live.iter().enumerate() {
            live.set_element(at as u32, env.create_uint32(*stamp)?)?;
        }
        result.set_named_property("live", live)?;
        let mut fresh = env.create_array_with_length(output.fresh.len())?;
        for (at, page) in output.fresh.iter().enumerate() {
            let mut item = env.create_object()?;
            item.set_named_property("stamp", env.create_uint32(page.stamp)?)?;
            item.set_named_property("info", env.create_string(&page.info)?)?;
            fresh.set_element(at as u32, item)?;
        }
        result.set_named_property("fresh", fresh)?;
        let mut skipped = env.create_array_with_length(output.skipped.len())?;
        for (at, (path, skip)) in output.skipped.iter().enumerate() {
            let mut item = env.create_object()?;
            item.set_named_property("path", string(&env, path)?)?;
            item.set_named_property("error", env.create_string(skip.tag())?)?;
            skipped.set_element(at as u32, item)?;
        }
        result.set_named_property("skipped", skipped)?;
        Ok(result)
    }
}

pub enum FileOut {
    Bytes(Option<Vec<u8>>),
    Written(bool, String),
    Path(String),
    Entries(Option<Vec<Entry>>),
    Scan(Option<Vec<(String, Scanned)>>),
    Units(Vec<Vec<u16>>),
}

type FileWork = Box<dyn FnOnce() -> Result<FileOut, StoreError> + Send>;

pub struct FileTask(Option<FileWork>);

impl Task for FileTask {
    type Output = FileOut;
    type JsValue = JsUnknown;

    fn compute(&mut self) -> napi::Result<FileOut> {
        let work = self
            .0
            .take()
            .ok_or_else(|| napi::Error::from_reason("io:task:Unknown"))?;
        work().map_err(|error| napi::Error::from_reason(error.code()))
    }

    fn resolve(&mut self, env: Env, output: FileOut) -> napi::Result<JsUnknown> {
        Ok(match output {
            FileOut::Bytes(None) | FileOut::Entries(None) | FileOut::Scan(None) => {
                env.get_null()?.into_unknown()
            }
            FileOut::Units(found) => strings(&env, &found)?.into_unknown(),
            FileOut::Scan(Some(found)) => {
                let mut array = env.create_array_with_length(found.len())?;
                for (at, (folder, scanned)) in found.into_iter().enumerate() {
                    let mut item = env.create_object()?;
                    item.set_named_property("folder", env.create_string(&folder)?)?;
                    match scanned {
                        Scanned::Missing => {}
                        Scanned::Text(text) => {
                            item.set_named_property("text", env.create_string(&text)?)?;
                        }
                        Scanned::Unreadable => {
                            item.set_named_property("unreadable", env.get_boolean(true)?)?;
                        }
                    }
                    array.set_element(at as u32, item)?;
                }
                array.into_unknown()
            }
            FileOut::Bytes(Some(bytes)) => env
                .create_buffer_with_data(bytes)?
                .into_raw()
                .into_unknown(),
            FileOut::Path(path) => env.create_string(&path)?.into_unknown(),
            FileOut::Written(done, path) => {
                let mut item = env.create_object()?;
                item.set_named_property("done", env.get_boolean(done)?)?;
                item.set_named_property("path", env.create_string(&path)?)?;
                item.into_unknown()
            }
            FileOut::Entries(Some(found)) => {
                let mut array = env.create_array_with_length(found.len())?;
                for (at, entry) in found.into_iter().enumerate() {
                    let mut item = env.create_object()?;
                    item.set_named_property("name", env.create_string(&entry.name)?)?;
                    let kind = match entry.kind {
                        Kind::File => "file",
                        Kind::Directory => "directory",
                        Kind::Symlink => "symlink",
                        Kind::Missing | Kind::Other => "other",
                    };
                    item.set_named_property("type", env.create_string(kind)?)?;
                    array.set_element(at as u32, item)?;
                }
                array.into_unknown()
            }
        })
    }
}

fn file_task(
    work: impl FnOnce() -> Result<FileOut, StoreError> + Send + 'static,
) -> AsyncTask<FileTask> {
    AsyncTask::new(FileTask(Some(Box::new(work))))
}

fn shown(path: &std::path::Path) -> String {
    path.to_string_lossy().into_owned()
}

#[napi]
pub fn vault_file_read(base: String, relative: String, limit: f64) -> AsyncTask<FileTask> {
    file_task(move || {
        let target = vault_files::resolve(base.as_ref(), &relative)?;
        Ok(FileOut::Bytes(vault_files::read_small(
            &target,
            limit as u64,
        )?))
    })
}

#[napi]
pub fn vault_file_create(base: String, relative: String, content: Buffer) -> AsyncTask<FileTask> {
    let content = content.to_vec();
    file_task(move || {
        let target = vault_files::resolve(base.as_ref(), &relative)?;
        let done = vault_files::create(&target, &content)?;
        Ok(FileOut::Written(done, shown(&target)))
    })
}

#[napi]
pub fn vault_file_write_if_unchanged(
    base: String,
    relative: String,
    content: Buffer,
    expected: Buffer,
) -> AsyncTask<FileTask> {
    let content = content.to_vec();
    let expected = expected.to_vec();
    file_task(move || {
        let target = vault_files::resolve(base.as_ref(), &relative)?;
        let done = vault_files::write_if_unchanged(&target, &content, &expected)?;
        Ok(FileOut::Written(done, shown(&target)))
    })
}

#[napi]
pub fn vault_file_remove(base: String, relative: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let target = vault_files::resolve(base.as_ref(), &relative)?;
        let done = vault_files::remove(&target)?;
        Ok(FileOut::Written(done, shown(&target)))
    })
}

#[napi]
pub fn vault_file_append(base: String, relative: String, content: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let target = vault_files::resolve(base.as_ref(), &relative)?;
        vault_files::append(&target, content.as_bytes())?;
        Ok(FileOut::Path(shown(&target)))
    })
}

#[napi]
pub fn vault_file_entries(base: String, relative: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let target = vault_files::resolve(base.as_ref(), &relative)?;
        Ok(FileOut::Entries(vault_files::entries(&target)))
    })
}

#[napi]
pub struct ProjectCards {
    directory: String,
    inner: Arc<Mutex<Cards>>,
}

pub struct CardScan {
    directory: String,
    inner: Arc<Mutex<Cards>>,
}

impl Task for CardScan {
    type Output = Vec<(String, Found)>;
    type JsValue = JsObject;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .scan(self.directory.as_ref())
            .map_err(|error| napi::Error::from_reason(error.code()))
    }

    fn resolve(&mut self, env: Env, found: Self::Output) -> napi::Result<JsObject> {
        let mut array = env.create_array_with_length(found.len())?;
        for (at, (path, card)) in found.into_iter().enumerate() {
            let mut item = env.create_object()?;
            item.set_named_property("path", env.create_string(&path)?)?;
            match card {
                Found::Cached(stamp) => {
                    item.set_named_property("stamp", env.create_uint32(stamp)?)?;
                }
                Found::Fresh { stamp, info } => {
                    item.set_named_property("stamp", env.create_uint32(stamp)?)?;
                    match info {
                        Ok(info) => item.set_named_property("info", env.create_string(&info)?)?,
                        Err(error) => {
                            item.set_named_property("error", env.create_string(error)?)?
                        }
                    }
                }
                Found::Skipped(error) => {
                    item.set_named_property("error", env.create_string(error)?)?;
                }
            }
            array.set_element(at as u32, item)?;
        }
        Ok(array)
    }
}

#[napi]
impl ProjectCards {
    #[napi(constructor)]
    pub fn new(directory: String) -> Self {
        ProjectCards {
            directory,
            inner: Arc::new(Mutex::new(Cards::default())),
        }
    }

    #[napi]
    pub fn forget(&self, canonical: String) {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .forget(canonical.as_ref());
    }

    #[napi(ts_return_type = "Promise<unknown>")]
    pub fn scan(&self) -> AsyncTask<CardScan> {
        AsyncTask::new(CardScan {
            directory: self.directory.clone(),
            inner: self.inner.clone(),
        })
    }
}

#[napi]
pub fn vault_scan_folders(directory: String, name: String, limit: f64) -> AsyncTask<FileTask> {
    file_task(move || {
        Ok(FileOut::Scan(vault_files::scan_folders(
            directory.as_ref(),
            &name,
            limit as u64,
        )))
    })
}

fn folder_scan_json<T>(
    scan: vault_pages::FolderScan<T>,
    write: impl Fn(&mut Vec<u8>, &T),
) -> String {
    let mut out = b"{\"found\":[".to_vec();
    for (at, item) in scan.found.iter().enumerate() {
        if at > 0 {
            out.push(b',');
        }
        write(&mut out, item);
    }
    out.extend_from_slice(b"],\"unreadable\":[");
    for (at, file) in scan.unreadable.iter().enumerate() {
        if at > 0 {
            out.push(b',');
        }
        json::write_string(&mut out, file);
    }
    out.extend_from_slice(b"]}");
    String::from_utf8(out).unwrap_or_default()
}

#[napi]
pub fn vault_migrate(
    location: String,
    root: String,
    folder: String,
    directory: String,
    stamp: String,
) -> AsyncTask<FileTask> {
    file_task(move || {
        use tenon_engine::knowledge::vault_migrate::{self, MigrateError, Vault};
        let migrated = vault_migrate::migrate(
            location.as_ref(),
            &Vault {
                root: root.as_ref(),
                folder: &folder,
                directory: directory.as_ref(),
            },
            &stamp,
        );
        let mut out = Vec::new();
        match migrated {
            Ok(migrated) => {
                out.extend_from_slice(
                    format!("{{\"moved\":{},\"backup\":", migrated.moved).as_bytes(),
                );
                match &migrated.backup {
                    Some(backup) => json::write_string(&mut out, backup),
                    None => out.extend_from_slice(b"null"),
                }
                out.extend_from_slice(b",\"warnings\":[");
                for (at, (path, tag)) in migrated.warnings.iter().enumerate() {
                    if at > 0 {
                        out.push(b',');
                    }
                    out.push(b'[');
                    json::write_string(&mut out, path);
                    out.push(b',');
                    json::write_string(&mut out, tag);
                    out.push(b']');
                }
                out.extend_from_slice(if migrated.created_project {
                    b"],\"createdProject\":true}"
                } else {
                    b"],\"createdProject\":false}"
                });
            }
            Err(MigrateError::Store(error)) => return Err(error),
            Err(MigrateError::Exists(file)) => {
                out.extend_from_slice(b"{\"exists\":");
                json::write_string(&mut out, &file);
                out.push(b'}');
            }
            Err(MigrateError::Outside) => out.extend_from_slice(b"{\"outside\":true}"),
        }
        Ok(FileOut::Path(String::from_utf8(out).unwrap_or_default()))
    })
}

#[napi(object)]
pub struct VaultOpen {
    pub root: String,
    pub data: String,
    pub directory: String,
    pub name: String,
    pub repository: Option<String>,
    pub machine: String,
    pub id: String,
}

#[napi]
pub fn vault_open(input: VaultOpen) -> AsyncTask<FileTask> {
    file_task(move || {
        use tenon_engine::knowledge::vault_open::{self, Candidates, OpenError, Workspace};
        let opened = vault_open::open(
            input.root.as_ref(),
            input.data.as_ref(),
            &Workspace {
                directory: &input.directory,
                name: &input.name,
                repository: input.repository.as_deref(),
            },
            &Candidates {
                machine: &input.machine,
                id: &input.id,
            },
        );
        let mut out = Vec::new();
        match opened {
            Ok(opened) => {
                out.extend_from_slice(b"{\"folder\":");
                json::write_string(&mut out, &opened.folder);
                out.extend_from_slice(b",\"directory\":");
                json::write_string(&mut out, &opened.directory);
                out.extend_from_slice(b",\"id\":");
                json::write_string(&mut out, &opened.id);
                out.extend_from_slice(b",\"name\":");
                json::write_string(&mut out, &opened.name);
                out.extend_from_slice(b",\"machine\":");
                json::write_string(&mut out, &opened.machine);
                out.extend_from_slice(if opened.damaged {
                    b",\"damaged\":true}"
                } else {
                    b",\"damaged\":false}"
                });
            }
            Err(OpenError::Store(error)) => return Err(error),
            Err(OpenError::Unavailable(file)) => {
                out.extend_from_slice(b"{\"unavailable\":");
                json::write_string(&mut out, &file);
                out.push(b'}');
            }
            Err(OpenError::Exists(file)) => {
                out.extend_from_slice(b"{\"exists\":");
                json::write_string(&mut out, &file);
                out.push(b'}');
            }
        }
        Ok(FileOut::Path(String::from_utf8(out).unwrap_or_default()))
    })
}

#[napi]
pub fn vault_project_folders(directory: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let scan = vault_pages::project_folders(directory.as_ref());
        Ok(FileOut::Path(folder_scan_json(
            scan,
            |out, (id, folder)| {
                out.push(b'[');
                json::write_string(out, id);
                out.push(b',');
                json::write_string(out, folder);
                out.push(b']');
            },
        )))
    })
}

#[napi]
pub fn vault_workspace_folders(root: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let scan = vault_pages::workspace_folders(root.as_ref());
        Ok(FileOut::Path(folder_scan_json(scan, |out, item| {
            out.extend_from_slice(b"{\"folder\":");
            json::write_string(out, &item.folder);
            out.extend_from_slice(b",\"version\":1,\"id\":");
            json::write_string(out, &item.id);
            out.extend_from_slice(b",\"name\":");
            json::write_string(out, &item.name);
            if let Some(repository) = &item.repository {
                out.extend_from_slice(b",\"repository\":");
                json::write_string(out, repository);
            }
            out.push(b'}');
        })))
    })
}

#[napi]
pub fn workspace_project_folders(root: String) -> AsyncTask<FileTask> {
    file_task(move || {
        Ok(FileOut::Units(
            tenon_engine::workspace::project_folders(root.as_ref())
                .iter()
                .map(|folder| folder.encode_utf16().collect())
                .collect(),
        ))
    })
}

#[napi]
pub fn workspace_manifest_read(root: String) -> AsyncTask<FileTask> {
    file_task(move || {
        Ok(FileOut::Path(
            match tenon_engine::workspace::read_manifest(root.as_ref()) {
                Ok(value) => value.to_string(),
                Err(reason) => format!("{{\"reason\":\"{reason}\"}}"),
            },
        ))
    })
}

#[napi]
pub fn vault_conflicts(directory: String) -> AsyncTask<FileTask> {
    file_task(move || {
        Ok(FileOut::Units(
            tenon_engine::knowledge::vault_index::conflict_copies(directory.as_ref()),
        ))
    })
}

fn located(directory: &str, relative: &str) -> Result<std::path::PathBuf, StoreError> {
    tenon_engine::planner::store::resolve_in_location(directory.as_ref(), relative)
}

#[napi]
pub fn location_file_read(directory: String, relative: String, limit: f64) -> AsyncTask<FileTask> {
    file_task(move || {
        let target = located(&directory, &relative)?;
        Ok(FileOut::Bytes(vault_files::read_capped(
            &target,
            limit as u64,
        )?))
    })
}

#[napi]
pub fn location_file_write(
    directory: String,
    relative: String,
    content: Buffer,
) -> AsyncTask<FileTask> {
    let content = content.to_vec();
    file_task(move || {
        let target = located(&directory, &relative)?;
        vault_files::write(&target, &content)?;
        Ok(FileOut::Written(true, shown(&target)))
    })
}

#[napi]
pub fn location_file_create(
    directory: String,
    relative: String,
    content: Buffer,
) -> AsyncTask<FileTask> {
    let content = content.to_vec();
    file_task(move || {
        let target = located(&directory, &relative)?;
        let done = vault_files::create(&target, &content)?;
        Ok(FileOut::Written(done, shown(&target)))
    })
}

#[napi]
pub fn location_file_write_if_unchanged(
    directory: String,
    relative: String,
    content: Buffer,
    expected: Buffer,
) -> AsyncTask<FileTask> {
    let content = content.to_vec();
    let expected = expected.to_vec();
    file_task(move || {
        let target = located(&directory, &relative)?;
        let done = vault_files::write_if_unchanged(&target, &content, &expected)?;
        Ok(FileOut::Written(done, shown(&target)))
    })
}

#[napi]
pub fn location_file_remove(directory: String, relative: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let target = located(&directory, &relative)?;
        let done = vault_files::remove(&target)?;
        Ok(FileOut::Written(done, shown(&target)))
    })
}

#[napi]
pub fn file_mutation_create(path: String, content: Buffer) -> AsyncTask<FileTask> {
    let content = content.to_vec();
    file_task(move || {
        let done = vault_files::create(path.as_ref(), &content)?;
        Ok(FileOut::Written(done, path))
    })
}

#[napi]
pub fn file_mutation_write(path: String, content: Buffer) -> AsyncTask<FileTask> {
    let content = content.to_vec();
    file_task(move || {
        let existed = vault_files::write(path.as_ref(), &content)?;
        Ok(FileOut::Written(existed, path))
    })
}

#[napi]
pub fn file_mutation_write_preserving_bom(path: String, text: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let existed = vault_files::write_preserving_bom(path.as_ref(), &text)?;
        Ok(FileOut::Written(existed, path))
    })
}

#[napi]
pub fn file_mutation_write_if_unchanged(
    path: String,
    content: Buffer,
    expected: Buffer,
) -> AsyncTask<FileTask> {
    let content = content.to_vec();
    let expected = expected.to_vec();
    file_task(move || {
        let done = vault_files::write_if_unchanged(path.as_ref(), &content, &expected)?;
        Ok(FileOut::Written(done, path))
    })
}

#[napi]
pub fn file_mutation_remove(path: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let existed = vault_files::remove(path.as_ref())?;
        Ok(FileOut::Written(existed, path))
    })
}

#[napi]
pub fn vault_timeline_items(items: String) -> Option<String> {
    let items = vault_project::clean(vault_project::parse_items(&items)?)?;
    String::from_utf8(vault_project::items_compact(&items)).ok()
}

#[napi]
pub fn vault_timeline_read(base: String, folder: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let read = vault_project::read_timeline(base.as_ref(), &folder)?;
        Ok(FileOut::Bytes(Some(vault_project::timeline_json(
            &read.revision,
            read.damaged,
            false,
            Some(&read.items),
        ))))
    })
}

#[napi]
pub fn vault_timeline_write(
    base: String,
    folder: String,
    items: String,
    expected: Option<String>,
) -> AsyncTask<FileTask> {
    file_task(move || {
        let items = vault_project::parse_items(&items)
            .and_then(vault_project::clean)
            .ok_or(StoreError::Invalid("invalid_timeline"))?;
        let written =
            vault_project::write_timeline(base.as_ref(), &folder, &items, expected.as_deref())?;
        Ok(FileOut::Bytes(Some(vault_project::timeline_json(
            &written.revision,
            written.damaged,
            written.kept_aside,
            None,
        ))))
    })
}

#[napi]
pub fn vault_log_read(base: String, folder: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let log = vault_project::read_log(base.as_ref(), &folder)?;
        Ok(FileOut::Bytes(Some(vault_project::log_json(&log))))
    })
}

#[napi]
pub fn vault_log_remove(base: String, relative: String, line: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let done = vault_project::remove_log_line(base.as_ref(), &relative, &line)?;
        Ok(FileOut::Written(done, relative))
    })
}

fn page_out(
    page: &vault_pages::Page,
    updated: Option<usize>,
    effects: &Effects,
) -> Result<FileOut, StoreError> {
    let mut out = String::from("{\"page\":");
    out.push_str(&vault_pages::page_json(page)?);
    if let Some(updated) = updated {
        out.push_str(&format!(",\"updated\":{updated}"));
    }
    out.push(',');
    out.push_str(&vault_pages::effects_json(effects));
    out.push('}');
    Ok(FileOut::Bytes(Some(out.into_bytes())))
}

#[napi]
pub fn vault_page_read(base: String, relative: String, projects: bool) -> AsyncTask<FileTask> {
    file_task(move || {
        let by_folder = if projects {
            Projects::scan(base.as_ref()).by_folder()
        } else {
            ByFolder::empty()
        };
        let page = vault_pages::read_page(base.as_ref(), &relative, &by_folder)?;
        page_out(&page, None, &Effects::default())
    })
}

#[napi(object)]
pub struct PageWrite {
    pub body: String,
    pub title: Option<String>,
    pub properties: Option<String>,
    pub expected: Option<String>,
    pub create: bool,
    pub folder: Option<String>,
    pub id: String,
}

#[napi]
pub fn vault_page_write(base: String, relative: String, input: PageWrite) -> AsyncTask<FileTask> {
    file_task(move || {
        let mut effects = Effects::default();
        let write = Write {
            body: &input.body,
            title: input.title.as_deref(),
            properties: input.properties.as_deref(),
            expected: input.expected.as_deref(),
            create: input.create,
            folder: input.folder.as_deref(),
            id: &input.id,
        };
        let page = vault_pages::write_page(base.as_ref(), &relative, write, &mut effects)?;
        page_out(&page, None, &effects)
    })
}

#[napi]
pub fn vault_page_remove(base: String, relative: String, expected: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let mut effects = Effects::default();
        vault_pages::remove_page(base.as_ref(), &relative, &expected, &mut effects)?;
        let out = format!("{{{}}}", vault_pages::effects_json(&effects));
        Ok(FileOut::Bytes(Some(out.into_bytes())))
    })
}

#[napi]
pub fn vault_page_move(
    base: String,
    relative: String,
    expected: String,
    title: Option<String>,
    folder: Option<String>,
    root: bool,
) -> AsyncTask<FileTask> {
    file_task(move || {
        let mut effects = Effects::default();
        let target = match (&folder, root) {
            (Some(folder), _) => Target::Folder(folder),
            (None, true) => Target::Root,
            (None, false) => Target::Same,
        };
        let input = Move {
            expected: &expected,
            title: title.as_deref(),
            target,
        };
        let (page, updated) =
            vault_pages::move_page(base.as_ref(), &relative, input, &mut effects)?;
        page_out(&page, Some(updated), &effects)
    })
}

#[napi]
pub fn vault_page_history(base: String, relative: String) -> AsyncTask<FileTask> {
    file_task(move || {
        Ok(FileOut::Bytes(Some(
            vault_pages::history(base.as_ref(), &relative)?.into_bytes(),
        )))
    })
}

#[napi]
pub fn vault_page_version(base: String, relative: String, revision: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let out = vault_pages::version(base.as_ref(), &relative, &revision)?;
        Ok(FileOut::Bytes(Some(out.into_bytes())))
    })
}

#[napi]
pub fn vault_folder_pages(base: String, name: String) -> AsyncTask<FileTask> {
    file_task(move || {
        let mut effects = Effects::default();
        let pages = vault_pages::folder_pages(base.as_ref(), &name, &mut effects);
        let mut out = String::from("{\"pages\":[");
        let mut first = true;
        for page in &pages {
            let json = match vault_pages::page_json(page) {
                Ok(json) => json,
                Err(error) => {
                    effects.warnings.push((
                        "Skipping unreadable vault page",
                        page.info.path.clone(),
                        error.code(),
                    ));
                    continue;
                }
            };
            if !first {
                out.push(',');
            }
            first = false;
            out.push_str(&json);
        }
        out.push_str("],");
        out.push_str(&vault_pages::effects_json(&effects));
        out.push('}');
        Ok(FileOut::Bytes(Some(out.into_bytes())))
    })
}

#[napi]
pub fn project_card_decode(source: String, path: String) -> String {
    match card::decode(&source, &path) {
        Ok(decoded) => {
            let mut out = String::from("{\"info\":");
            out.push_str(&card::info_json(&decoded.card));
            out.push_str(",\"body\":");
            encode_units(&mut out, &decoded.body);
            out.push('}');
            out
        }
        Err(reason) => format!("{{\"reason\":\"{reason}\"}}"),
    }
}

#[napi]
pub fn project_card_encode(info: String, previous: Option<String>, body: Option<String>) -> String {
    let written = card::card_from_encoded(&info)
        .and_then(|card| card::encode(&card, previous.as_deref(), body.as_deref()));
    match written {
        Ok(source) => {
            let mut out = String::from("{\"source\":");
            encode_units(&mut out, &source.encode_utf16().collect::<Vec<u16>>());
            out.push('}');
            out
        }
        Err(reason) => format!("{{\"reason\":\"{reason}\"}}"),
    }
}

#[napi]
pub fn collate_keys(values: Vec<JsString>) -> napi::Result<Vec<Buffer>> {
    values
        .into_iter()
        .map(|value| Ok(collate::key(&units(value)?).bytes().into()))
        .collect()
}

#[napi(object)]
pub struct ProjectImage {
    pub extension: Option<String>,
    pub bytes: Option<Buffer>,
    pub reason: Option<String>,
}

#[napi]
pub fn project_image_decode(data_url: String) -> ProjectImage {
    match tenon_engine::planner::image::decode(&data_url) {
        Ok(image) => ProjectImage {
            extension: Some(image.extension.into()),
            bytes: Some(image.bytes.into()),
            reason: None,
        },
        Err(reason) => ProjectImage {
            extension: None,
            bytes: None,
            reason: Some(reason.into()),
        },
    }
}

#[napi]
pub fn project_image_data_url(name: String, bytes: Buffer) -> Option<String> {
    tenon_engine::planner::image::data_url(&name, &bytes)
}

#[napi]
pub fn workspace_instructions_read(root: String) -> AsyncTask<FileTask> {
    file_task(move || {
        use tenon_engine::workspace::{read_instructions, Instructions};
        let mut out = Vec::new();
        match read_instructions(root.as_ref())? {
            Instructions::Missing => out.extend_from_slice(b"{\"content\":null}"),
            Instructions::Refused(reason) => {
                out.extend_from_slice(format!("{{\"reason\":\"{reason}\"}}").as_bytes())
            }
            Instructions::Found(content) => {
                out.extend_from_slice(b"{\"content\":");
                json::write_string(&mut out, &content);
                out.push(b'}');
            }
        }
        Ok(FileOut::Path(String::from_utf8(out).unwrap_or_default()))
    })
}

#[napi]
pub fn planner_timelines_sync(
    directory: String,
    touched: Option<Vec<String>>,
) -> AsyncTask<FileTask> {
    file_task(move || {
        let synced =
            tenon_engine::planner::timelines::sync(directory.as_ref(), touched.as_deref())?;
        let mut out = format!(
            "{{\"migrated\":{},\"movedAside\":{},\"skipped\":[",
            synced.notes.migrated,
            synced
                .notes
                .moved_aside
                .map(|reason| format!("\"{reason}\""))
                .unwrap_or_else(|| "null".into())
        )
        .into_bytes();
        for (index, skipped) in synced.skipped.iter().enumerate() {
            if index > 0 {
                out.push(b',');
            }
            out.extend_from_slice(b"{\"path\":");
            json::write_string(&mut out, &skipped.path);
            out.extend_from_slice(b",\"error\":");
            match skipped.error {
                Some(error) => json::write_string(&mut out, error),
                None => out.extend_from_slice(b"null"),
            }
            out.push(b'}');
        }
        out.extend_from_slice(b"],\"failure\":");
        match &synced.failure {
            Some(failure) => json::write_string(&mut out, &failure.code()),
            None => out.extend_from_slice(b"null"),
        }
        out.push(b'}');
        Ok(FileOut::Path(String::from_utf8(out).unwrap_or_default()))
    })
}
