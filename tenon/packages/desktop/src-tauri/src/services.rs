use crate::ipc::Reply;
use serde_json::Value;
use std::collections::BTreeMap;
use tauri::{AppHandle, WebviewWindow};

pub fn start(_app: &AppHandle) {}

pub async fn bridge_env() -> BTreeMap<String, String> {
    BTreeMap::new()
}

pub fn block_browser_origin(_origin: &str) {}

pub fn server_ready(_app: &AppHandle, _url: &str) {}

pub async fn stop_all() {}

pub fn shutdown() {}

pub async fn transcribe(_app: AppHandle, _samples: Vec<u8>) -> Reply {
    Ok(serde_json::json!({ "error": { "code": "unavailable" } }))
}

pub fn clipboard_png() -> Option<Vec<u8>> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    let image = crate::app::handle().clipboard().read_image().ok()?;
    let (width, height) = (image.width(), image.height());
    if width == 0 || height == 0 {
        return None;
    }
    let buffer = image::RgbaImage::from_raw(width, height, image.rgba().to_vec())?;
    let mut out = std::io::Cursor::new(Vec::new());
    buffer.write_to(&mut out, image::ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

pub async fn dispatch(_app: AppHandle, _window: WebviewWindow, channel: String, _args: Vec<Value>) -> Reply {
    Err(format!("No handler registered for '{channel}'"))
}
