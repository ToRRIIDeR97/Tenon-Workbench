use crate::ipc::Reply;
use crate::{google_calendar, remote_access, thread_sync};
use serde_json::Value;
use std::collections::BTreeMap;
use tauri::{AppHandle, WebviewWindow};

pub fn start(_app: &AppHandle) {}

pub async fn bridge_env() -> BTreeMap<String, String> {
    BTreeMap::new()
}

pub fn block_browser_origin(_origin: &str) {}

pub fn server_ready(_app: &AppHandle, url: &str) {
    remote_access::set_target(url);
    tauri::async_runtime::spawn(remote_access::start());
}

pub async fn stop_all() {
    remote_access::stop();
}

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

fn arg(args: &[Value], index: usize) -> Value {
    args.get(index).cloned().unwrap_or(Value::Null)
}

fn focus(window: &WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

pub async fn dispatch(_app: AppHandle, window: WebviewWindow, channel: String, args: Vec<Value>) -> Reply {
    let input = arg(&args, 0);
    match channel.as_str() {
        "google-calendar-status" => Ok(google_calendar::status()),
        "google-calendar-connect" => {
            let result = google_calendar::connect(&input).await;
            focus(&window);
            result
        }
        "google-calendar-sync" => google_calendar::sync().await,
        "google-calendar-write" => google_calendar::write(&input).await,
        "google-task-write" => google_calendar::write_task(&input).await,
        "google-calendar-discard-conflict" => {
            if !input.get("idempotencyKey").is_some_and(Value::is_string) {
                return Err("google_idempotency_invalid".into());
            }
            google_calendar::discard_conflict(&input)
        }
        "google-calendar-disconnect" => google_calendar::disconnect(&input).await,
        "thread-sync-status" => Ok(thread_sync::status()),
        "thread-sync-set-client" => thread_sync::set_client(&input).await,
        "thread-sync-sign-in" => {
            let result = thread_sync::sign_in().await;
            focus(&window);
            result
        }
        "thread-sync-cancel-sign-in" => {
            thread_sync::cancel_sign_in();
            Ok(Value::Null)
        }
        "thread-sync-sign-out" => Ok(thread_sync::sign_out().await),
        "thread-sync-create-key" => thread_sync::create_key(),
        "thread-sync-enter-phrase" => thread_sync::enter_phrase(input.as_str().unwrap_or_default()),
        "thread-sync-forget-key" => Ok(thread_sync::forget_key()),
        "remote-access-status" => Ok(remote_access::status()),
        "remote-access-configure" => remote_access::configure(&input).await,
        _ => Err(format!("No handler registered for '{channel}'")),
    }
}
