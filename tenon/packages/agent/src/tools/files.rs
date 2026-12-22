use std::fmt;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::Path;

const BOM: char = '\u{feff}';

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bom {
    pub bom: bool,
    pub text: String,
}

#[derive(Debug)]
pub struct FileError {
    method: &'static str,
    path: String,
    cause: io::Error,
}

#[cfg(target_os = "macos")]
const LINK_LOOP: Option<i32> = Some(62);
#[cfg(all(unix, not(target_os = "macos")))]
const LINK_LOOP: Option<i32> = Some(40);
#[cfg(not(unix))]
const LINK_LOOP: Option<i32> = None;

fn is_link_loop(error: &io::Error) -> bool {
    LINK_LOOP.is_some() && error.raw_os_error() == LINK_LOOP
}

pub fn unresolved(error: &io::Error, path: &str) -> String {
    let reason = match error.kind() {
        _ if is_link_loop(error) => "ELOOP: too many symbolic links encountered",
        ErrorKind::NotADirectory => "ENOTDIR: not a directory",
        ErrorKind::PermissionDenied => "EACCES: permission denied",
        _ => return format!("Cannot open {path}: {error}"),
    };
    format!("{reason}, lstat '{path}'")
}

impl fmt::Display for FileError {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        let reason = match self.cause.kind() {
            _ if is_link_loop(&self.cause) => "BadResource",
            ErrorKind::NotFound => "NotFound",
            ErrorKind::PermissionDenied => "PermissionDenied",
            ErrorKind::AlreadyExists => "AlreadyExists",
            ErrorKind::IsADirectory | ErrorKind::NotADirectory => "BadResource",
            ErrorKind::ResourceBusy => "Busy",
            _ => "Unknown",
        };
        write!(out, "{reason}: FileSystem.{} ({})", self.method, self.path)
    }
}

impl std::error::Error for FileError {}

fn fail(method: &'static str, path: &str) -> impl FnOnce(io::Error) -> FileError {
    let path = path.to_owned();
    move |cause| FileError {
        method,
        path,
        cause,
    }
}

pub fn split_bom(text: &str) -> Bom {
    let rest = text.strip_prefix(BOM);
    Bom {
        bom: rest.is_some(),
        text: rest.unwrap_or(text).to_owned(),
    }
}

pub fn join_bom(text: &str, bom: bool) -> String {
    let text = text.strip_prefix(BOM).unwrap_or(text);
    if bom {
        format!("{BOM}{text}")
    } else {
        text.to_owned()
    }
}

pub fn read(path: &str) -> Result<Bom, FileError> {
    let bytes = fs::read(path).map_err(fail("readFile", path))?;
    Ok(split_bom(&String::from_utf8_lossy(&bytes)))
}

pub fn write(path: &str, text: &str) -> Result<(), FileError> {
    match fs::write(path, text) {
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if let Some(parent) = Path::new(path).parent() {
                let made = fs::create_dir_all(parent);
                made.map_err(fail("makeDirectory", &parent.to_string_lossy()))?;
            }
            fs::write(path, text).map_err(fail("writeFile", path))
        }
        result => result.map_err(fail("writeFile", path)),
    }
}

pub fn remove(path: &str) -> Result<(), FileError> {
    if fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir()) {
        return Err(fail("remove", path)(ErrorKind::Other.into()));
    }
    fs::remove_file(path).map_err(fail("remove", path))
}
