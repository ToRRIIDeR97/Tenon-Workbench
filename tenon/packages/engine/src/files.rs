use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf, MAIN_SEPARATOR};

use serde_json::{json, Value};

use crate::collate;
use crate::ignore::Ignore;
use crate::json::{js_trim, write_string};
use crate::knowledge::vault_files;
use crate::knowledge::vault_index::inside;
use crate::knowledge::vault_project::hash;
use crate::planner::image::base64_encode;
use crate::planner::store::{canonical, normalize};

const READ_LIMIT: u64 = 20 * 1024 * 1024;
const MIME: &[(&str, &str)] = &[
    ("avif", "image/avif"),
    ("bmp", "image/bmp"),
    (
        "docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ),
    ("flac", "audio/x-flac"),
    ("gif", "image/gif"),
    ("gz", "application/gzip"),
    ("heic", "image/heic"),
    ("ico", "image/vnd.microsoft.icon"),
    ("jpeg", "image/jpeg"),
    ("jpg", "image/jpeg"),
    ("m4a", "audio/mp4"),
    ("mov", "video/quicktime"),
    ("mp3", "audio/mpeg"),
    ("mp4", "video/mp4"),
    ("ogg", "audio/ogg"),
    ("otf", "font/otf"),
    ("pdf", "application/pdf"),
    ("png", "image/png"),
    (
        "pptx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ),
    ("tif", "image/tiff"),
    ("tiff", "image/tiff"),
    ("ttf", "font/ttf"),
    ("wasm", "application/wasm"),
    ("wav", "audio/wav"),
    ("webm", "video/webm"),
    ("webp", "image/webp"),
    ("woff", "font/woff"),
    ("woff2", "font/woff2"),
    (
        "xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ),
    ("zip", "application/zip"),
];

fn mime(path: &Path) -> Option<&'static str> {
    let Some(extension) = path.extension() else {
        return Some("application/octet-stream");
    };
    let extension = extension.to_str()?.to_ascii_lowercase();
    MIME.iter()
        .find(|(name, _)| *name == extension)
        .map(|(_, mime)| *mime)
}

struct Place {
    absolute: PathBuf,
    real: Option<PathBuf>,
}

fn place(directory: &Path, path: &str) -> Option<Place> {
    let absolute = normalize(&directory.join(path));
    if !inside(directory, &absolute) {
        return None;
    }
    let real = match canonical(&absolute) {
        Ok(real) => real,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Some(Place {
                absolute,
                real: None,
            })
        }
        Err(_) => return None,
    };
    let root = canonical(directory).ok()?;
    inside(&root, &real).then_some(Place {
        absolute,
        real: Some(real),
    })
}

#[cfg(unix)]
fn owned(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let mine = fs::metadata("/proc/self").or_else(|_| fs::metadata(std::env::temp_dir()));
    match (fs::metadata(path), mine) {
        (Ok(theirs), Ok(mine)) => theirs.uid() == mine.uid(),
        _ => false,
    }
}

#[cfg(not(unix))]
fn owned(_: &Path) -> bool {
    true
}

fn project_root(directory: &Path) -> Option<PathBuf> {
    let Some(root) = directory
        .ancestors()
        .find(|folder| folder.join(".git").exists())
    else {
        return directory.ancestors().last().map(Path::to_path_buf);
    };
    let git = root.join(".git");
    let config = fs::read_to_string(git.join("config")).ok()?;
    let plain = fs::symlink_metadata(&git).ok()?.is_dir()
        && git.join("HEAD").is_file()
        && git.join("objects").is_dir()
        && git.join("refs").is_dir()
        && !config.to_ascii_lowercase().contains("worktree")
        && owned(root)
        && owned(&git);
    plain.then(|| root.to_path_buf())
}

fn rules(root: &Path) -> Option<Ignore> {
    let mut ignore = Ignore::default();
    for name in [".gitignore", ".ignore"] {
        if let Ok(bytes) = fs::read(root.join(name)) {
            let text = String::from_utf8(bytes).ok()?;
            ignore.add(text.strip_prefix('\u{feff}').unwrap_or(&text))?;
        }
    }
    Some(ignore)
}

fn relative(base: &Path, path: &Path) -> Option<String> {
    path.strip_prefix(base).ok()?.to_str().map(str::to_string)
}

pub fn list(directory: &Path, path: &str) -> Option<String> {
    let place = place(directory, path)?;
    let real = place.real?;
    let root = project_root(directory)?;
    let ignore = rules(&root)?;
    let mut found = Vec::new();
    for entry in fs::read_dir(&real).ok()? {
        let entry = entry.ok()?;
        let kind = entry.file_type().ok()?;
        if !kind.is_dir() && !kind.is_file() {
            continue;
        }
        let name = entry.file_name().into_string().ok()?;
        if !name.is_ascii() {
            return None;
        }
        let absolute = place.absolute.join(&name);
        let mut shown = relative(directory, &absolute)?;
        if kind.is_dir() {
            shown.push(MAIN_SEPARATOR);
        }
        found.push((
            !kind.is_dir(),
            collate::key_str(&shown),
            name,
            shown,
            absolute,
        ));
    }
    found.sort_by(|left, right| (left.0, &left.1).cmp(&(right.0, &right.1)));
    let mut seen = HashMap::new();
    let mut out = Vec::with_capacity(found.len());
    for (file, _, name, shown, absolute) in found {
        let mut tested = relative(&root, &absolute)?;
        if cfg!(windows) {
            tested = tested.replace('\\', "/");
        }
        if !file {
            tested.push('/');
        }
        out.push(json!({
            "name": name,
            "path": shown,
            "absolute": absolute.to_str()?,
            "type": if file { "file" } else { "directory" },
            "ignored": ignore.ignores(&tested, &mut seen),
        }));
    }
    Some(Value::Array(out).to_string())
}

pub fn read(directory: &Path, path: &str) -> Option<String> {
    let Some(real) = place(directory, path)?.real else {
        return Some(json!({ "type": "text", "content": "" }).to_string());
    };
    let meta = fs::metadata(&real).ok()?;
    if !meta.is_file() || meta.len() > READ_LIMIT {
        return None;
    }
    let bytes = fs::read(&real).ok()?;
    let text = std::str::from_utf8(&bytes).ok();
    if let Some(text) = text.filter(|_| !bytes.contains(&0)) {
        let mut out = b"{\"type\":\"text\",\"content\":".to_vec();
        write_string(&mut out, js_trim(text));
        out.push(b'}');
        return String::from_utf8(out).ok();
    }
    let mime = mime(&real)?;
    let content = base64_encode(&bytes);
    Some(format!(
        "{{\"type\":\"binary\",\"content\":\"{content}\",\"encoding\":\"base64\",\"mimeType\":\"{mime}\"}}"
    ))
}

fn with_outer_whitespace(current: &str, content: &str) -> String {
    let content = js_trim(content);
    let inner = js_trim(current);
    if inner.is_empty() {
        return format!("{current}{content}");
    }
    let start = current.find(inner).unwrap_or(0);
    let (leading, rest) = current.split_at(start);
    format!("{leading}{content}{}", &rest[inner.len()..])
}

pub fn write(directory: &Path, payload: &str) -> Option<String> {
    let input: Value = serde_json::from_str(payload).ok()?;
    let input = input.as_object()?;
    let text = |name: &str| input.get(name).and_then(Value::as_str);
    let (path, content, expected) = (text("path")?, text("content")?, text("expectedHash")?);
    let real = place(directory, path)?.real?;
    if !fs::metadata(&real).ok()?.is_file() {
        return None;
    }
    let bytes = fs::read(&real).ok()?;
    let current = std::str::from_utf8(&bytes).ok()?;
    if bytes.contains(&0) || hash(js_trim(current)) != expected {
        return None;
    }
    let next = with_outer_whitespace(current, content);
    vault_files::write_if_unchanged(&real, next.as_bytes(), &bytes)
        .ok()?
        .then(|| json!({ "hash": hash(js_trim(content)) }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_reads_and_saves_files() {
        let base = std::env::temp_dir().join(format!("tenon-files-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("dist")).unwrap();
        let base = fs::canonicalize(&base).unwrap();
        for folder in [".git/objects", ".git/refs"] {
            fs::create_dir_all(base.join(folder)).unwrap();
        }
        fs::write(base.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(base.join(".git/config"), "[core]\n").unwrap();
        fs::write(base.join(".gitignore"), "/dist\n").unwrap();
        fs::write(base.join("a.txt"), "\n one \n").unwrap();
        fs::write(base.join("x.png"), [0x89, 0x50, 0]).unwrap();
        let listed: Value = serde_json::from_str(&list(&base, "").unwrap()).unwrap();
        let names: Vec<_> = listed
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                (
                    item["path"].as_str().unwrap().to_string(),
                    item["ignored"] == true,
                )
            })
            .collect();
        let slash = MAIN_SEPARATOR;
        assert_eq!(
            names,
            [
                (format!(".git{slash}"), false),
                (format!("dist{slash}"), true),
                (".gitignore".into(), false),
                ("a.txt".into(), false),
                ("x.png".into(), false)
            ]
        );
        assert!(list(&base, "../").is_none());
        fs::write(base.join("dist/é"), "").unwrap();
        assert!(list(&base, "dist").is_none());
        assert_eq!(
            read(&base, "a.txt").unwrap(),
            r#"{"type":"text","content":"one"}"#
        );
        assert_eq!(
            read(&base, "none").unwrap(),
            r#"{"type":"text","content":""}"#
        );
        fs::write(base.join("latin.png"), [b'a', 0xe9]).unwrap();
        assert!(read(&base, "latin.png")
            .unwrap()
            .contains(r#""content":"Yek=""#));
        assert!(read(&base, "x.png")
            .unwrap()
            .contains(r#""mimeType":"image/png""#));
        let payload =
            json!({ "path": "a.txt", "content": "two", "expectedHash": hash("one") }).to_string();
        assert_eq!(
            write(&base, &payload).unwrap(),
            format!(r#"{{"hash":"{}"}}"#, hash("two"))
        );
        assert_eq!(fs::read_to_string(base.join("a.txt")).unwrap(), "\n two \n");
        assert!(write(&base, &payload).is_none());
        fs::remove_dir_all(&base).unwrap();
    }
}
