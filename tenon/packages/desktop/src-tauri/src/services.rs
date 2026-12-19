use crate::ipc::Reply;
use crate::{browser, device, dictation, google_calendar, harness_sync, logging, mail, remote_access, thread_sync, wsl};
use serde_json::Value;
use std::collections::BTreeMap;
use tauri::{AppHandle, WebviewWindow};

pub fn start(app: &AppHandle) {
    let paths = crate::identity::paths();
    let config = harness_sync::config(&paths.user_data, &paths.home, crate::identity::identity().packaged);
    let handle = app.clone();
    harness_sync::start(config, move |notice| crate::ipc::emit_all(&handle, "harness-sync-changed", notice));
}

async fn pick_sync_file(window: WebviewWindow, picker: harness_sync::Picker) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let dialog = window.dialog().file().set_parent(&window).add_filter("Harness Sync file", &["json"]);
    tauri::async_runtime::spawn_blocking(move || {
        let picked = match picker {
            harness_sync::Picker::New => dialog.set_title("Save the sync file in a Google Drive folder").set_file_name("harness-sync.json").blocking_save_file(),
            harness_sync::Picker::Existing => dialog.set_title("Open your Harness Sync file").blocking_pick_file(),
        };
        picked.and_then(|path| path.into_path().ok()).map(|path| path.to_string_lossy().to_string())
    })
    .await
    .ok()
    .flatten()
}

pub async fn bridge_env() -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    match browser::start_bridge().await {
        Ok(endpoint) => {
            env.insert("TENON_BROWSER_URL".into(), endpoint.url);
            env.insert("TENON_BROWSER_TOKEN".into(), endpoint.token);
        }
        Err(error) => logging::error("browser bridge failed", serde_json::json!({ "error": error.to_string() })),
    }
    match mail::start_endpoint().await {
        Ok(endpoint) => {
            env.insert("TENON_MAIL_URL".into(), endpoint.url);
            env.insert("TENON_MAIL_TOKEN".into(), endpoint.token);
        }
        Err(error) => logging::error("mail endpoint failed", serde_json::json!({ "error": error.to_string() })),
    }
    env.extend(thread_sync::server_env());
    if let Some((id, secret)) = google_calendar::oauth_client().await {
        env.insert("TENON_GOOGLE_CLIENT_ID".into(), id);
        env.insert("TENON_GOOGLE_CLIENT_SECRET".into(), secret);
    }
    env
}

pub fn block_browser_origin(origin: &str) {
    browser::block_origin(origin);
}

pub fn server_ready(_app: &AppHandle, url: &str) {
    remote_access::set_target(url);
    tauri::async_runtime::spawn(remote_access::start());
    wsl::initialize();
}

pub async fn stop_all() {
    remote_access::stop();
    wsl::stop_all();
}

pub fn shutdown() {
    harness_sync::stop();
    dictation::dispose();
}

pub async fn transcribe(_app: AppHandle, samples: Vec<u8>) -> Reply {
    Ok(dictation::transcribe_samples(&samples).await)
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
    if channel.starts_with("dictation-") {
        if let Some(reply) = dictation::handle(&window, &channel, &args).await {
            return reply;
        }
    }
    if let Some(reply) = wsl::handle(&window, &channel, &args).await {
        return reply;
    }
    if channel.starts_with("harness-sync-") {
        let picker_window = window.clone();
        if let Some(reply) = harness_sync::handle(&channel, &args, move |picker| pick_sync_file(picker_window, picker)).await {
            return Ok(reply);
        }
    }
    let input = arg(&args, 0);
    let platform = || match input.as_str() {
        Some(platform @ ("android" | "ios")) => Some(platform.to_string()),
        _ => None,
    };
    let device_id = || args.get(1).and_then(Value::as_str).map(str::to_string);
    match channel.as_str() {
        "browser-show" => browser::show(&window, &input),
        "browser-navigate" => match input.as_str() {
            Some(url) => browser::navigate(&window, url).await,
            None => Ok(Value::Null),
        },
        "browser-history" => browser::history(input.as_str().unwrap_or_default()),
        "browser-capture" => browser::capture_data_url(&input).await,
        "browser-pick" => browser::pick().await,
        "device-status" => Ok(device::status().await),
        "device-boot" => match (platform(), device_id()) {
            (Some(platform), Some(id)) => device::boot(&platform, &id).await.map(|_| Value::Null),
            _ => Ok(Value::Null),
        },
        "device-screenshot" => match (platform(), device_id()) {
            (Some(platform), Some(id)) => {
                use base64::Engine;
                let png = device::screenshot(&platform, &id).await?;
                Ok(Value::String(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png))))
            }
            _ => Ok(Value::Null),
        },
        "device-input" => match (platform(), device_id(), args.get(2).filter(|input| input.is_object())) {
            (Some(platform), Some(id), Some(input)) => device::input(&platform, &id, input).await.map(|_| Value::Null),
            _ => Ok(Value::Null),
        },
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
        "mail-available" => Ok(mail::available()),
        "mail-accounts" => Ok(mail::accounts()),
        "mail-connect" => match input.as_str() {
            Some(kind @ ("gmail" | "outlook")) => mail::connect(kind).await,
            _ => Err("mail_provider_invalid".into()),
        },
        "mail-add-imap" => mail::add_imap(&input).await,
        "mail-remove" => Ok(mail::remove(input.as_str().unwrap_or_default())),
        _ => Err(format!("No handler registered for '{channel}'")),
    }
}
