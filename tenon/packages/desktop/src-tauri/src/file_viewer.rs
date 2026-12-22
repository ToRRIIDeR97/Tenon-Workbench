use crate::platform::is_unc_path;
use crate::protocol::{content_type, parse_range};
use std::borrow::Cow;
use std::collections::VecDeque;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::http::{header, Request, Response, StatusCode};

pub const SCHEME: &str = "tenon-file";
const HOST: &str = "local";
const MAX_ISSUED: usize = 500;
const ALLOWED: [&str; 27] = [
    "pdf", "mp4", "webm", "mov", "m4v", "ogv", "xlsx", "xls", "ods", "docx", "png", "jpg", "jpeg", "gif", "webp",
    "avif", "bmp", "mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus", "glb", "gltf",
];

fn issued() -> &'static Mutex<VecDeque<(String, PathBuf)>> {
    static ISSUED: OnceLock<Mutex<VecDeque<(String, PathBuf)>>> = OnceLock::new();
    ISSUED.get_or_init(Default::default)
}

fn lookup(token: &str) -> Option<PathBuf> {
    issued().lock().expect("viewer lock").iter().find(|(id, _)| id == token).map(|(_, path)| path.clone())
}

fn extension(path: &Path) -> String {
    path.extension().map(|ext| ext.to_string_lossy().to_ascii_lowercase()).unwrap_or_default()
}

fn fold(path: &Path) -> String {
    let text = path.to_string_lossy().to_string();
    if cfg!(any(windows, target_os = "macos")) {
        text.to_lowercase()
    } else {
        text
    }
}

pub fn is_inside(root: &Path, file: &Path) -> bool {
    let root = fold(root);
    let file = fold(file);
    let sep = std::path::MAIN_SEPARATOR;
    let prefix = if root.ends_with(sep) { root.clone() } else { format!("{root}{sep}") };
    file.len() > prefix.len() && file.starts_with(&prefix)
}

fn lexical(directory: &str, path: &str) -> Option<PathBuf> {
    let root = Path::new(directory);
    if !root.is_absolute() || is_unc_path(directory) {
        return None;
    }
    let mut out = PathBuf::from(root);
    for component in Path::new(path).components() {
        match component {
            std::path::Component::Normal(part) => out.push(part),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            _ => out = PathBuf::from(component.as_os_str()),
        }
    }
    is_inside(root, &out).then_some(out)
}

fn scheme_origin() -> String {
    if cfg!(windows) {
        format!("http://{SCHEME}.localhost")
    } else {
        format!("{SCHEME}://{HOST}")
    }
}

pub fn viewer_url(directory: &str, path: &str) -> Option<String> {
    let lexical = lexical(directory, path)?;
    let requested = extension(&lexical);
    if !ALLOWED.contains(&requested.as_str()) {
        return None;
    }
    let root = std::fs::canonicalize(directory).ok()?;
    let file = std::fs::canonicalize(&lexical).ok()?;
    if !is_inside(&root, &file) || extension(&file) != requested || !file.is_file() {
        return None;
    }
    let token = uuid::Uuid::new_v4().to_string();
    let name = file.file_name()?.to_string_lossy().to_string();
    let mut list = issued().lock().expect("viewer lock");
    list.push_back((token.clone(), file));
    if list.len() > MAX_ISSUED {
        list.pop_front();
    }
    let encoded = percent_encoding::utf8_percent_encode(&name, percent_encoding::NON_ALPHANUMERIC);
    Some(format!("{}/{token}/{encoded}", scheme_origin()))
}

fn token_of(url: &url::Url) -> Option<String> {
    url.path_segments()?.next().map(str::to_string)
}

pub fn is_frame_url(url: &url::Url) -> bool {
    let ours = (url.scheme() == SCHEME && url.host_str() == Some(HOST))
        || (url.scheme() == "http" && url.host_str() == Some(&format!("{SCHEME}.localhost")));
    ours && token_of(url).is_some_and(|token| lookup(&token).is_some())
}

fn allowed_origin(origin: &str) -> bool {
    if origin == "oc://renderer" || origin == "http://oc.localhost" {
        return true;
    }
    let Some(rest) = origin.strip_prefix("http://localhost:").or_else(|| origin.strip_prefix("http://127.0.0.1:")) else {
        return false;
    };
    !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit())
}

fn empty(status: StatusCode) -> Response<Cow<'static, [u8]>> {
    Response::builder().status(status).body(Cow::Borrowed(&b"Not found"[..])).expect("static response")
}

pub fn handle(request: &Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let Ok(url) = url::Url::parse(&request.uri().to_string()) else { return empty(StatusCode::BAD_REQUEST) };
    let file = if is_frame_url(&url) { token_of(&url).and_then(|token| lookup(&token)) } else { None };
    let Some(file) = file.filter(|_| request.method() == "GET") else { return empty(StatusCode::NOT_FOUND) };
    let Ok(mut handle) = std::fs::File::open(&file) else { return empty(StatusCode::NOT_FOUND) };
    let len = handle.metadata().map(|meta| meta.len() as usize).unwrap_or(0);
    let name = file.to_string_lossy().to_string();
    let mut builder = Response::builder()
        .header(header::CONTENT_TYPE, content_type(&name))
        .header(header::ACCEPT_RANGES, "bytes")
        .header("X-Content-Type-Options", "nosniff");
    if let Some(origin) = request.headers().get(header::ORIGIN).and_then(|value| value.to_str().ok()) {
        if allowed_origin(origin) {
            builder = builder.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin).header(header::VARY, "Origin");
        }
    }
    if extension(&file) != "pdf" {
        builder = builder.header("Content-Security-Policy", "default-src 'none'; script-src 'none'; object-src 'none'");
    }
    let range = request.headers().get(header::RANGE).and_then(|value| value.to_str().ok()).map(|value| parse_range(value, len));
    let (status, start, end) = match range {
        Some(Some((start, end))) => (StatusCode::PARTIAL_CONTENT, start, end),
        Some(None) => {
            return builder
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                .body(Cow::Borrowed(&[][..]))
                .expect("range response")
        }
        None => (StatusCode::OK, 0, len.saturating_sub(1)),
    };
    let size = if len == 0 { 0 } else { end - start + 1 };
    let mut body = vec![0u8; size];
    if handle.seek(SeekFrom::Start(start as u64)).is_err() || handle.read_exact(&mut body).is_err() {
        return empty(StatusCode::NOT_FOUND);
    }
    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"));
    }
    builder.status(status).body(Cow::Owned(body)).expect("file response")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issues_urls_only_for_allowed_files_inside_the_directory() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.pdf"), b"%PDF").unwrap();
        std::fs::write(dir.path().join("a.txt"), b"x").unwrap();
        let root = dir.path().to_string_lossy().to_string();
        assert!(viewer_url(&root, "a.pdf").is_some());
        assert!(viewer_url(&root, "a.txt").is_none());
        assert!(viewer_url(&root, "../a.pdf").is_none());
        assert!(viewer_url("relative", "a.pdf").is_none());
    }

    #[test]
    fn allows_renderer_and_loopback_origins() {
        assert!(allowed_origin("oc://renderer"));
        assert!(allowed_origin("http://localhost:5173"));
        assert!(!allowed_origin("http://localhost:"));
        assert!(!allowed_origin("https://example.com"));
    }
}
