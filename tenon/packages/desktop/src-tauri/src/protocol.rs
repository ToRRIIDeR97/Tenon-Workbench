use crate::logging::{self, Level};
use crate::platform::redact_url;
use serde_json::json;
use std::borrow::Cow;
use std::path::{Component, Path, PathBuf};
use tauri::http::{header, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, Runtime};

pub const SCHEME: &str = "oc";
const HOSTS: [&str; 2] = ["renderer", "oc.localhost"];
const CONTENT_POLICY: &str = "object-src 'none'; base-uri 'none'; form-action 'none'";
const CONTENT_POLICY_REPORT: &str =
    "img-src 'self' data: blob: tenon-file:; media-src 'self' data: blob: tenon-file:";

pub fn content_type(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "txt" => "text/plain; charset=utf-8",
        "pdf" => "application/pdf",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

pub fn safe_relative(pathname: &str) -> Option<PathBuf> {
    let decoded = percent_encoding::percent_decode_str(pathname).decode_utf8().ok()?;
    let mut out = PathBuf::new();
    for component in Path::new(decoded.trim_start_matches('/')).components() {
        match component {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            _ => return None,
        }
    }
    if out.as_os_str().is_empty() {
        out.push("index.html");
    }
    Some(out)
}

pub fn parse_range(value: &str, len: usize) -> Option<(usize, usize)> {
    let spec = value.trim().strip_prefix("bytes=")?;
    if spec.contains(',') || len == 0 {
        return None;
    }
    let (start, end) = spec.split_once('-')?;
    let (start, end) = match (start.trim(), end.trim()) {
        ("", suffix) => {
            let n: usize = suffix.parse().ok()?;
            if n == 0 {
                return None;
            }
            (len.saturating_sub(n), len - 1)
        }
        (s, "") => (s.parse().ok()?, len - 1),
        (s, e) => (s.parse().ok()?, e.parse::<usize>().ok()?.min(len - 1)),
    };
    (start <= end && start < len).then_some((start, end))
}

fn not_found(status: StatusCode, body: &'static str) -> Response<Cow<'static, [u8]>> {
    Response::builder().status(status).body(Cow::Borrowed(body.as_bytes())).expect("static response")
}

pub fn refused() -> Response<Cow<'static, [u8]>> {
    not_found(StatusCode::FORBIDDEN, "Forbidden")
}

fn dev_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../out/renderer")
}

fn load<R: Runtime>(app: &AppHandle<R>, relative: &Path) -> Option<Vec<u8>> {
    let key = relative.to_string_lossy().replace('\\', "/");
    if let Some(asset) = app.asset_resolver().get(key.clone()) {
        return Some(asset.bytes);
    }
    if crate::identity::identity().packaged {
        return None;
    }
    std::fs::read(dev_root().join(relative)).ok()
}

pub fn handle<R: Runtime>(app: &AppHandle<R>, request: &Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let uri = request.uri();
    let shown = redact_url(&uri.to_string());
    if !HOSTS.contains(&uri.host().unwrap_or("")) {
        logging::write("protocol", "rejected host", json!({ "url": shown }), Level::Warn);
        return not_found(StatusCode::NOT_FOUND, "Not found");
    }
    let Some(relative) = safe_relative(uri.path()) else {
        logging::write("protocol", "rejected path", json!({ "url": shown }), Level::Warn);
        return not_found(StatusCode::BAD_REQUEST, "Bad request");
    };
    let Some(bytes) = load(app, &relative) else {
        logging::write(
            "protocol",
            "fetch failed",
            json!({ "url": shown, "file": relative.to_string_lossy(), "status": 404 }),
            Level::Error,
        );
        return not_found(StatusCode::NOT_FOUND, "Not found");
    };
    let path = relative.to_string_lossy().to_string();
    let mut builder = Response::builder()
        .header(header::CONTENT_TYPE, content_type(&path))
        .header(header::ACCEPT_RANGES, "bytes");
    if path.to_ascii_lowercase().ends_with(".html") {
        builder = builder
            .header("Content-Security-Policy", CONTENT_POLICY)
            .header("Content-Security-Policy-Report-Only", CONTENT_POLICY_REPORT)
            .header(header::CACHE_CONTROL, "no-cache");
    }
    let len = bytes.len();
    if let Some(range) = request.headers().get(header::RANGE).and_then(|value| value.to_str().ok()) {
        return match parse_range(range, len) {
            Some((start, end)) => builder
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
                .body(Cow::Owned(bytes[start..=end].to_vec()))
                .expect("range response"),
            None => builder
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{len}"))
                .body(Cow::Borrowed(&[][..]))
                .expect("range response"),
        };
    }
    builder.status(StatusCode::OK).body(Cow::Owned(bytes)).expect("asset response")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_paths_outside_the_renderer() {
        assert!(safe_relative("/../secret").is_none());
        assert!(safe_relative("/%2e%2e/secret").is_none());
        assert_eq!(safe_relative("/").unwrap(), PathBuf::from("index.html"));
        assert_eq!(safe_relative("/assets/a%20b.js").unwrap(), PathBuf::from("assets/a b.js"));
    }

    #[test]
    fn parses_single_byte_ranges() {
        assert_eq!(parse_range("bytes=0-9", 100), Some((0, 9)));
        assert_eq!(parse_range("bytes=90-", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=50-500", 100), Some((50, 99)));
        assert_eq!(parse_range("bytes=100-", 100), None);
        assert_eq!(parse_range("bytes=0-1,4-5", 100), None);
    }

    #[test]
    fn maps_common_content_types() {
        assert_eq!(content_type("index.html"), "text/html; charset=utf-8");
        assert_eq!(content_type("a/b.WASM"), "application/wasm");
    }
}
