use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::calendar::{self, Invalid, Parsed};
use crate::json::Record;

pub const CALENDAR_PATH: &str = ".tenon/calendar-v1.json";
const LEGACY_CALENDAR_PATH: &str = ".second-brain/calendar-v1.json";
const LIMIT: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreError {
    Invalid(&'static str),
    Conflict(&'static str),
    Path(&'static str),
    Missing,
    Io(&'static str, String),
}

impl StoreError {
    pub fn code(&self) -> String {
        match self {
            StoreError::Invalid(reason) => format!("invalid:{reason}"),
            StoreError::Conflict(reason) => format!("conflict:{reason}"),
            StoreError::Path(reason) => format!("path:{reason}"),
            StoreError::Missing => "missing:".into(),
            StoreError::Io(method, kind) => format!("io:{method}:{kind}"),
        }
    }
}

impl From<Invalid> for StoreError {
    fn from(error: Invalid) -> Self {
        StoreError::Invalid(error.0)
    }
}

pub(crate) fn io(method: &'static str) -> impl Fn(io::Error) -> StoreError {
    move |error| StoreError::Io(method, format!("{:?}", error.kind()))
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Notes {
    pub migrated: bool,
    pub moved_aside: Option<&'static str>,
}

pub struct Read {
    pub snapshot: String,
    pub notes: Notes,
}

pub struct Saved {
    pub snapshot: String,
    pub touched: Option<Vec<String>>,
    pub notes: Notes,
}

fn strip_verbatim(path: PathBuf) -> PathBuf {
    if !cfg!(windows) {
        return path;
    }
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        Some(rest) => PathBuf::from(format!(r"\\{}", &rest[4..])),
        None => path,
    }
}

pub(crate) fn canonical(path: &Path) -> io::Result<PathBuf> {
    fs::canonicalize(path).map(strip_verbatim)
}

pub fn windows_path(path: &str) -> String {
    if !cfg!(windows) {
        return path.to_string();
    }
    let bytes = path.as_bytes();
    let drive = |index: usize| {
        bytes
            .get(index)
            .filter(|b| b.is_ascii_alphabetic())
            .map(|b| (*b as char).to_ascii_uppercase())
    };
    let boundary = |index: usize| matches!(bytes.get(index), None | Some(b'/') | Some(b'\\'));
    if bytes.first() == Some(&b'/') {
        if let Some(letter) = drive(1) {
            if bytes.get(2) == Some(&b':') && boundary(3) {
                return format!("{letter}:/{}", path.get(4..).unwrap_or(""));
            }
            if matches!(bytes.get(2), None | Some(b'/')) {
                return format!("{letter}:/{}", path.get(3..).unwrap_or(""));
            }
        }
        for prefix in ["/cygdrive/", "/mnt/"] {
            if let Some(rest) = path.strip_prefix(prefix) {
                let rest_bytes = rest.as_bytes();
                if rest_bytes.first().is_some_and(u8::is_ascii_alphabetic)
                    && matches!(rest_bytes.get(1), None | Some(b'/'))
                {
                    let letter = (rest_bytes[0] as char).to_ascii_uppercase();
                    return format!("{letter}:/{}", rest.get(2..).unwrap_or(""));
                }
            }
        }
    }
    path.to_string()
}

pub fn resolve_directory(directory: &str) -> io::Result<PathBuf> {
    let absolute = std::path::absolute(windows_path(directory))?;
    match canonical(&absolute) {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(normalize(&absolute)),
        Err(error) => Err(error),
    }
}

pub(crate) fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn resolve_in_location(directory: &Path, relative: &str) -> Result<PathBuf, StoreError> {
    Ok(Location::open(directory)?
        .resolve(relative, directory)?
        .canonical)
}

pub(crate) struct Target {
    pub(crate) canonical: PathBuf,
}

pub(crate) struct Location {
    root: PathBuf,
}

impl Location {
    pub(crate) fn open(directory: &Path) -> Result<Self, StoreError> {
        Ok(Location {
            root: canonical(directory).map_err(io("realPath"))?,
        })
    }

    pub(crate) fn resolve(&self, relative: &str, directory: &Path) -> Result<Target, StoreError> {
        let absolute = normalize(&directory.join(relative));
        let resolved = match canonical(&absolute) {
            Ok(existing) => existing,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let mut anchor = absolute.parent().map(Path::to_path_buf).unwrap_or_default();
                loop {
                    match canonical(&anchor) {
                        Ok(found) => {
                            if !fs::metadata(&found).map_err(io("stat"))?.is_dir() {
                                return Err(StoreError::Path("non_directory_ancestor"));
                            }
                            let rest = absolute.strip_prefix(&anchor).unwrap_or(&absolute);
                            break found.join(rest);
                        }
                        Err(error) if error.kind() == ErrorKind::NotFound => {
                            match anchor.parent() {
                                Some(parent) if parent != anchor => anchor = parent.to_path_buf(),
                                _ => return Err(StoreError::Path("non_directory_ancestor")),
                            }
                        }
                        Err(error) => return Err(io("realPath")(error)),
                    }
                }
            }
            Err(error) => return Err(io("realPath")(error)),
        };
        if !resolved.starts_with(&self.root) {
            return Err(StoreError::Path("location_escape"));
        }
        Ok(Target {
            canonical: resolved,
        })
    }
}

pub(crate) fn read_optional(path: &Path) -> Result<Option<Vec<u8>>, StoreError> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io("readFile")(error)),
    }
}

pub(crate) fn text(bytes: &[u8]) -> String {
    let decoded = String::from_utf8_lossy(bytes);
    decoded
        .strip_prefix('\u{FEFF}')
        .unwrap_or(&decoded)
        .to_string()
}

static COUNTER: AtomicU64 = AtomicU64::new(0);

pub(crate) fn temp_path(path: &Path) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let unique = format!(
        "{:x}-{:x}-{:x}",
        std::process::id(),
        nanos,
        COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    path.with_file_name(format!(".{name}.{unique}.tmp"))
}

fn transient(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::PermissionDenied | ErrorKind::ResourceBusy
    )
}

pub(crate) fn retry<T>(mut operation: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut delay = Duration::from_millis(25);
    for _ in 0..4 {
        match operation() {
            Err(error) if transient(&error) => {
                std::thread::sleep(delay);
                delay *= 2;
            }
            other => return other,
        }
    }
    operation()
}

pub(crate) fn write_temp(temp: &Path, content: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(temp)?;
    file.write_all(content)?;
    file.sync_all()
}

pub(crate) fn ensure_dir(path: &Path) -> Result<(), StoreError> {
    match path.parent() {
        Some(parent) => fs::create_dir_all(parent).map_err(io("ensureDir")),
        None => Ok(()),
    }
}

pub(crate) fn replace(path: &Path, content: &[u8]) -> Result<(), StoreError> {
    let existing = match fs::metadata(path) {
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(io("stat")(error)),
    };
    if existing.is_some() {
        OpenOptions::new()
            .write(true)
            .open(path)
            .map_err(io("access"))?;
    } else {
        ensure_dir(path)?;
    }
    let temp = temp_path(path);
    match write_temp(&temp, content) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::PermissionDenied => {
            let _ = fs::remove_file(&temp);
            return fs::write(path, content).map_err(io("writeFile"));
        }
        Err(error) => {
            let _ = fs::remove_file(&temp);
            return Err(io("writeFile")(error));
        }
    }
    #[cfg(unix)]
    if let Some(metadata) = &existing {
        let _ = fs::set_permissions(&temp, metadata.permissions());
    }
    retry(|| fs::rename(&temp, path)).map_err(|error| {
        let _ = fs::remove_file(&temp);
        io("rename")(error)
    })
}

pub(crate) enum Created {
    Done,
    Exists,
}

pub(crate) fn publish_new(path: &Path, content: &[u8]) -> Result<Created, StoreError> {
    ensure_dir(path)?;
    let temp = temp_path(path);
    let result = (|| {
        write_temp(&temp, content).map_err(io("writeFile"))?;
        match fs::hard_link(&temp, path) {
            Ok(()) => Ok(Created::Done),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(Created::Exists),
            Err(_) => {
                if path.exists() {
                    return Ok(Created::Exists);
                }
                fs::rename(&temp, path).map_err(io("rename"))?;
                Ok(Created::Done)
            }
        }
    })();
    let _ = fs::remove_file(&temp);
    result
}

pub(crate) fn fingerprint(path: &Path) -> u64 {
    path.to_string_lossy()
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        })
}

pub(crate) fn lock(target: &Path) -> Result<File, StoreError> {
    lock_file(&format!("calendar-{:016x}", fingerprint(target)))
}

pub(crate) fn lock_file(name: &str) -> Result<File, StoreError> {
    let folder = std::env::temp_dir().join("tenon-locks");
    fs::create_dir_all(&folder).map_err(io("ensureDir"))?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(folder.join(format!("{name}.lock")))
        .map_err(io("open"))?;
    file.lock().map_err(io("lock"))?;
    Ok(file)
}

pub(crate) struct CalendarFile {
    pub(crate) target: Target,
    pub(crate) notes: Notes,
}

pub(crate) fn calendar_file(directory: &Path) -> Result<CalendarFile, StoreError> {
    let location = Location::open(directory)?;
    let target = location.resolve(CALENDAR_PATH, directory)?;
    let mut notes = Notes::default();
    if !target.canonical.exists() {
        let legacy = location.resolve(LEGACY_CALENDAR_PATH, directory)?;
        if let Some(bytes) = read_optional(&legacy.canonical)? {
            publish_new(&target.canonical, &bytes)?;
            match retry(|| fs::remove_file(&legacy.canonical)) {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => return Err(io("remove")(error)),
            }
            if let Some(parent) = legacy.canonical.parent() {
                let _ = fs::remove_dir(parent);
            }
            notes.migrated = true;
        }
    }
    match fs::metadata(&target.canonical) {
        Ok(metadata) if metadata.len() > LIMIT => return Err(StoreError::Invalid("too_large")),
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(io("stat")(error)),
    }
    Ok(CalendarFile { target, notes })
}

pub fn read(directory: &Path) -> Result<Read, StoreError> {
    let file = calendar_file(directory)?;
    let bytes = read_optional(&file.target.canonical)?;
    let source = bytes.as_deref().map(text).unwrap_or_default();
    Ok(Read {
        snapshot: calendar::decode(&source)?,
        notes: file.notes,
    })
}

pub fn search(directory: &Path, needle: &str, limit: usize) -> Result<(String, Notes), StoreError> {
    let file = calendar_file(directory)?;
    let bytes = read_optional(&file.target.canonical)?;
    let source = bytes.as_deref().map(text).unwrap_or_default();
    let parsed = calendar::decode_records(&source)?;
    Ok((parsed.search(needle, limit), file.notes))
}

pub fn save_payload(
    directory: &Path,
    payload: &str,
    revision: &str,
) -> Option<Result<Saved, StoreError>> {
    let payload = calendar::parse_payload(payload)?;
    let expected = payload.expected_revision.as_deref().map(str::to_owned);
    Some(save_records(
        directory,
        payload.events,
        payload.tasks,
        expected.as_deref(),
        revision,
    ))
}

pub fn save_lists(
    directory: &Path,
    events: &str,
    tasks: &str,
    expected: Option<&str>,
    revision: &str,
) -> Result<Saved, StoreError> {
    let (events, tasks) = calendar::parse_lists(events, tasks)?;
    save_records(directory, events, tasks, expected, revision)
}

fn moment() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default()
}

fn save_records(
    directory: &Path,
    events: Vec<Record>,
    tasks: Vec<Record>,
    expected: Option<&str>,
    revision: &str,
) -> Result<Saved, StoreError> {
    let mut file = calendar_file(directory)?;
    let next: Parsed = calendar::encode_records(events, tasks, revision)?;
    let source = next.render(true);
    if source.len() as u64 > LIMIT {
        return Err(StoreError::Invalid("too_large"));
    }
    let path = file.target.canonical.clone();
    let _guard = lock(&path)?;
    let bytes = read_optional(&path)?;
    let current_text = bytes.as_deref().map(text).unwrap_or_default();
    let current = match calendar::decode_records(&current_text) {
        Ok(parsed) => Some(parsed),
        Err(Invalid(reason @ ("invalid_json" | "invalid_document"))) => {
            let aside = PathBuf::from(format!("{}.corrupt-{}", path.to_string_lossy(), moment()));
            fs::rename(&path, aside).map_err(io("rename"))?;
            file.notes.moved_aside = Some(reason);
            None
        }
        Err(error) => return Err(error.into()),
    };
    if let (Some(current), Some(expected)) = (&current, expected) {
        if current.revision != expected {
            return Err(StoreError::Conflict("stale"));
        }
    }
    match (&current, &bytes) {
        (Some(_), Some(bytes)) => {
            let now = read_optional(&path)?;
            if now.as_deref() != Some(bytes.as_slice()) {
                return Err(StoreError::Conflict("stale"));
            }
            replace(&path, source.as_bytes())?;
        }
        _ => {
            if let Created::Exists = publish_new(&path, source.as_bytes())? {
                return Err(StoreError::Conflict("stale"));
            }
        }
    }
    let touched = current.as_ref().map(|current| {
        current
            .project_ids()
            .chain(next.project_ids())
            .map(str::to_owned)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect()
    });
    Ok(Saved {
        snapshot: next.render(false),
        touched,
        notes: file.notes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "tenon-engine-{name}-{}-{}",
            std::process::id(),
            moment()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        canonical(&root).unwrap()
    }

    const EVENT: &str =
        r#"{"id":"e1","title":"Review","date":"2026-08-26","source":"local","syncState":"local"}"#;

    fn payload(expected: Option<&str>) -> String {
        match expected {
            Some(revision) => {
                format!(r#"{{"expectedRevision":"{revision}","events":[{EVENT}],"tasks":[]}}"#)
            }
            None => format!(r#"{{"events":[{EVENT}],"tasks":[]}}"#),
        }
    }

    #[test]
    fn saves_reads_and_detects_stale_revisions() {
        let root = workspace("save");
        assert_eq!(
            read(&root).unwrap().snapshot,
            r#"{"version":2,"revision":"","events":[],"tasks":[]}"#
        );
        let saved = save_payload(&root, &payload(None), "R1").unwrap().unwrap();
        assert_eq!(saved.touched, Some(Vec::new()));
        assert!(saved.snapshot.contains(r#""revision":"R1""#));
        let file = fs::read_to_string(root.join(CALENDAR_PATH)).unwrap();
        assert!(file.starts_with("{\n  \"version\": 2,\n  \"revision\": \"R1\""));
        assert_eq!(
            save_payload(&root, &payload(Some("old")), "R2")
                .unwrap()
                .err(),
            Some(StoreError::Conflict("stale"))
        );
        assert!(save_payload(&root, &payload(Some("R1")), "R2")
            .unwrap()
            .is_ok());
        assert!(read(&root).unwrap().snapshot.contains(r#""revision":"R2""#));
        assert!(save_payload(&root, r#"{"events":[{"id":1}],"tasks":[]}"#, "R3").is_none());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn moves_the_legacy_calendar_once() {
        let root = workspace("legacy");
        fs::create_dir_all(root.join(".second-brain")).unwrap();
        let calendar = r#"{"version":2,"revision":"r1","events":[],"tasks":[]}"#;
        fs::write(root.join(LEGACY_CALENDAR_PATH), calendar).unwrap();
        let first = read(&root).unwrap();
        assert!(first.notes.migrated);
        assert_eq!(
            fs::read_to_string(root.join(CALENDAR_PATH)).unwrap(),
            calendar
        );
        assert!(!root.join(".second-brain").exists());
        assert!(!read(&root).unwrap().notes.migrated);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn moves_an_undecodable_calendar_aside_but_keeps_newer_versions() {
        let root = workspace("corrupt");
        fs::create_dir_all(root.join(".tenon")).unwrap();
        fs::write(root.join(CALENDAR_PATH), "{\"version\": 2, \"events\": [").unwrap();
        assert_eq!(read(&root).err(), Some(StoreError::Invalid("invalid_json")));
        let saved = save_payload(&root, &payload(None), "R1").unwrap().unwrap();
        assert_eq!(saved.notes.moved_aside, Some("invalid_json"));
        assert_eq!(saved.touched, None);
        let names: Vec<String> = fs::read_dir(root.join(".tenon"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(
            names
                .iter()
                .filter(|name| name.starts_with("calendar-v1.json.corrupt-"))
                .count(),
            1
        );
        fs::write(root.join(CALENDAR_PATH), r#"{"version":3,"events":[]}"#).unwrap();
        assert_eq!(
            save_payload(&root, &payload(None), "R2").unwrap().err(),
            Some(StoreError::Invalid("unsupported_version"))
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_calendar_folder_that_escapes_the_workspace() {
        let root = workspace("escape");
        let outside = workspace("outside");
        std::os::unix::fs::symlink(&outside, root.join(".tenon")).unwrap();
        assert_eq!(read(&root).err(), Some(StoreError::Path("location_escape")));
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn maps_windows_style_paths_only_on_windows() {
        if cfg!(windows) {
            assert_eq!(windows_path("/c/Users/me"), "C:/Users/me");
            assert_eq!(windows_path("/mnt/d/work"), "D:/work");
        } else {
            assert_eq!(windows_path("/c/Users/me"), "/c/Users/me");
        }
    }
}
