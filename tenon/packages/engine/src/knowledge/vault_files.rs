use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use super::vault_index::inside;
use crate::planner::store::{
    canonical, fingerprint, io, lock_file, normalize, publish_new, replace, retry, Created,
    StoreError,
};

pub enum Kind {
    Missing,
    File,
    Directory,
    Symlink,
    Other,
}

pub struct Entry {
    pub name: String,
    pub kind: Kind,
}

const STRIPES: u64 = 256;

type Locks = Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>;

fn locks() -> &'static Locks {
    static LOCKS: OnceLock<Locks> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn with_lock<T>(target: &Path, work: impl FnOnce() -> T) -> T {
    let slot = {
        let mut table = locks()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        table.entry(target.to_path_buf()).or_default().clone()
    };
    let result = {
        let _held = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _shared = lock_file(&format!("files-{:03}", fingerprint(target) % STRIPES));
        work()
    };
    let mut table = locks()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if Arc::strong_count(&slot) == 2 {
        table.remove(target);
    }
    result
}

pub fn kind(path: &Path) -> Kind {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Kind::Symlink,
        Ok(metadata) if metadata.is_file() => Kind::File,
        Ok(metadata) if metadata.is_dir() => Kind::Directory,
        Ok(_) => Kind::Other,
        Err(_) => Kind::Missing,
    }
}

pub fn resolve(base: &Path, relative: &str) -> Result<PathBuf, StoreError> {
    let absolute = normalize(
        &relative
            .split('/')
            .fold(base.to_path_buf(), |out, segment| out.join(segment)),
    );
    let mut anchor = absolute.clone();
    while anchor != base && matches!(kind(&anchor), Kind::Missing) {
        match anchor.parent() {
            Some(parent) if parent != anchor => anchor = parent.to_path_buf(),
            _ => break,
        }
    }
    let real = canonical(&anchor).map_err(|_| StoreError::Invalid("outside_vault"))?;
    if !inside(base, &real) {
        return Err(StoreError::Invalid("outside_vault"));
    }
    let rest = absolute.strip_prefix(&anchor).unwrap_or(Path::new(""));
    Ok(if rest.as_os_str().is_empty() {
        real
    } else {
        real.join(rest)
    })
}

pub fn read_small(path: &Path, limit: u64) -> Result<Option<Vec<u8>>, StoreError> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io("stat")(error)),
    };
    if !metadata.is_file() {
        return Err(StoreError::Invalid("not_a_file"));
    }
    if metadata.len() > limit {
        return Err(StoreError::Invalid("too_large"));
    }
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io("readFile")(error)),
    }
}

pub fn read_capped(path: &Path, limit: u64) -> Result<Option<Vec<u8>>, StoreError> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io("stat")(error)),
    };
    if metadata.len() > limit {
        return Err(StoreError::Invalid("too_large"));
    }
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io("readFile")(error)),
    }
}

pub fn create(path: &Path, content: &[u8]) -> Result<bool, StoreError> {
    with_lock(path, || {
        publish_new(path, content).map(|created| matches!(created, Created::Done))
    })
}

pub fn write(path: &Path, content: &[u8]) -> Result<bool, StoreError> {
    with_lock(path, || {
        let existed = fs::metadata(path).is_ok();
        replace(path, content)?;
        Ok(existed)
    })
}

const BOM: &[u8] = &[0xef, 0xbb, 0xbf];

pub fn write_preserving_bom(path: &Path, text: &str) -> Result<bool, StoreError> {
    with_lock(path, || {
        let stripped = text.trim_start_matches('\u{FEFF}');
        let current = match fs::read(path) {
            Ok(bytes) => Some(bytes),
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(error) => return Err(io("readFile")(error)),
        };
        let bom = stripped.len() != text.len()
            || current
                .as_deref()
                .is_some_and(|bytes| bytes.starts_with(BOM));
        let content = if bom {
            [BOM, stripped.as_bytes()].concat()
        } else {
            stripped.as_bytes().to_vec()
        };
        replace(path, &content)?;
        Ok(current.is_some())
    })
}

pub fn write_if_unchanged(
    path: &Path,
    content: &[u8],
    expected: &[u8],
) -> Result<bool, StoreError> {
    with_lock(path, || {
        let current = fs::read(path).map_err(io("readFile"))?;
        if current != expected {
            return Ok(false);
        }
        replace(path, content)?;
        Ok(true)
    })
}

pub fn remove(path: &Path) -> Result<bool, StoreError> {
    let unknown = || StoreError::Io("remove", "Unknown".into());
    with_lock(path, || match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => Err(unknown()),
        Err(error) if error.kind() == ErrorKind::NotADirectory => Err(unknown()),
        _ => match retry(|| fs::remove_file(path)) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
            Err(error) if error.kind() == ErrorKind::NotADirectory => Err(unknown()),
            Err(error) => Err(io("remove")(error)),
        },
    })
}

pub fn entries(path: &Path) -> Option<Vec<Entry>> {
    let found = fs::read_dir(path).ok()?;
    Some(
        found
            .filter_map(Result::ok)
            .map(|entry| Entry {
                name: entry.file_name().to_string_lossy().into_owned(),
                kind: match entry.file_type() {
                    Ok(kind) if kind.is_symlink() => Kind::Symlink,
                    Ok(kind) if kind.is_file() => Kind::File,
                    Ok(kind) if kind.is_dir() => Kind::Directory,
                    _ => Kind::Other,
                },
            })
            .collect(),
    )
}

pub fn append(path: &Path, content: &[u8]) -> Result<(), StoreError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(io("makeDirectory"))?;
    }
    with_lock(path, || {
        if !matches!(kind(path), Kind::Missing | Kind::File) {
            return Err(StoreError::Invalid("not_a_file"));
        }
        let mut file = OpenOptions::new()
            .append(true)
            .create(true)
            .open(path)
            .map_err(io("writeFile"))?;
        file.write_all(content).map_err(io("writeFile"))
    })
}

pub enum Scanned {
    Missing,
    Text(String),
    Unreadable,
}

pub fn scan_folders(directory: &Path, name: &str, limit: u64) -> Option<Vec<(String, Scanned)>> {
    let found = entries(directory)?;
    Some(
        found
            .into_iter()
            .filter(|entry| matches!(entry.kind, Kind::Directory) && !entry.name.starts_with('.'))
            .map(|entry| {
                let file = directory.join(&entry.name).join(name);
                let scanned = match read_small(&file, limit) {
                    Ok(None) => Scanned::Missing,
                    Ok(Some(bytes)) => Scanned::Text(String::from_utf8_lossy(&bytes).into_owned()),
                    Err(_) => Scanned::Unreadable,
                };
                (entry.name, scanned)
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault(name: &str) -> PathBuf {
        let folder =
            std::env::temp_dir().join(format!("tenon-vault-files-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();
        canonical(&folder).unwrap()
    }

    #[test]
    fn resolves_missing_targets_under_the_real_parent() {
        let base = vault("resolve");
        fs::create_dir_all(base.join("A")).unwrap();
        assert_eq!(
            resolve(&base, "A/b/c.md").unwrap(),
            base.join("A").join("b").join("c.md")
        );
        assert_eq!(resolve(&base, "x.md").unwrap(), base.join("x.md"));
        assert!(matches!(
            resolve(&base, "../x.md"),
            Err(StoreError::Invalid("outside_vault"))
        ));
        #[cfg(unix)]
        {
            let outside = vault("resolve-outside");
            std::os::unix::fs::symlink(&outside, base.join("link")).unwrap();
            assert!(matches!(
                resolve(&base, "link/x.md"),
                Err(StoreError::Invalid("outside_vault"))
            ));
            std::os::unix::fs::symlink(base.join("gone"), base.join("dangling")).unwrap();
            assert!(matches!(
                resolve(&base, "dangling/x.md"),
                Err(StoreError::Invalid("outside_vault"))
            ));
        }
    }

    #[test]
    fn creates_once_and_writes_only_unchanged_files() {
        let base = vault("write");
        let page = base.join("A").join("p.md");
        assert!(create(&page, b"one").unwrap());
        assert!(!create(&page, b"two").unwrap());
        assert!(!write_if_unchanged(&page, b"three", b"two").unwrap());
        assert!(write_if_unchanged(&page, b"three", b"one").unwrap());
        assert_eq!(read_small(&page, 10).unwrap().unwrap(), b"three");
        assert!(matches!(
            read_small(&page, 2),
            Err(StoreError::Invalid("too_large"))
        ));
        assert!(matches!(
            read_small(&base.join("A"), 10),
            Err(StoreError::Invalid("not_a_file"))
        ));
        assert_eq!(read_small(&base.join("none.md"), 10).unwrap(), None);
        append(&base.join("A").join("log").join("m.md"), b"- a\n").unwrap();
        append(&base.join("A").join("log").join("m.md"), b"- b\n").unwrap();
        assert_eq!(
            fs::read(base.join("A").join("log").join("m.md")).unwrap(),
            b"- a\n- b\n"
        );
        assert!(remove(&page).unwrap());
        assert!(!remove(&page).unwrap());
        assert_eq!(entries(&base.join("A")).unwrap().len(), 1);
    }

    #[test]
    fn keeps_one_bom_and_refuses_to_remove_folders() {
        let base = vault("bom");
        let page = base.join("p.txt");
        assert!(!write_preserving_bom(&page, "\u{FEFF}\u{FEFF}a").unwrap());
        assert_eq!(fs::read(&page).unwrap(), b"\xef\xbb\xbfa");
        assert!(write_preserving_bom(&page, "b").unwrap());
        assert_eq!(fs::read(&page).unwrap(), b"\xef\xbb\xbfb");
        assert!(write(&page, b"c").unwrap());
        assert!(!write_preserving_bom(&base.join("q.txt"), "d").unwrap());
        assert_eq!(fs::read(base.join("q.txt")).unwrap(), b"d");
        assert_eq!(remove(&base).unwrap_err().code(), "io:remove:Unknown");
        assert_eq!(
            remove(&page.join("x")).unwrap_err().code(),
            "io:remove:Unknown"
        );
    }
}
