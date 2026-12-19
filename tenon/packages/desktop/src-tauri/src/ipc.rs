use crate::app::{self, state};
use crate::files::{self, VaultMove};
use crate::identity::paths;
use crate::logging::{self, Level};
use crate::store::{self, renderer_store, settings, DEFAULT_SERVER_URL_KEY, VAULT_FOLDER_KEY};
use crate::translations::t;
use crate::{services, ui, windows};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager, Webview, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, FilePath};

pub type Reply = Result<Value, String>;

fn sender(app: &AppHandle, webview: &Webview) -> Result<WebviewWindow, String> {
    let window = crate::windows::lookup(app, webview.label()).ok_or("Untrusted IPC sender")?;
    if window.as_ref().label() != webview.label() {
        return Err("Untrusted IPC sender".into());
    }
    Ok(window)
}

fn trusted(window: &WebviewWindow) -> Result<(), String> {
    if window.as_ref().label() == crate::browser::LABEL {
        return Err("Untrusted IPC sender".into());
    }
    let url = window.url().map_err(|_| "Untrusted IPC sender".to_string())?;
    if windows::is_renderer_url(&url) {
        return Ok(());
    }
    Err("Untrusted IPC sender".into())
}

pub fn arg(args: &[Value], index: usize) -> Value {
    args.get(index).cloned().unwrap_or(Value::Null)
}

pub fn arg_str(args: &[Value], index: usize) -> Option<String> {
    args.get(index).and_then(Value::as_str).map(str::to_string)
}

fn ok() -> Reply {
    Ok(Value::Null)
}

fn path_string(path: FilePath) -> Option<String> {
    path.into_path().ok().map(|path| path.to_string_lossy().to_string())
}

fn file_dialog(window: &WebviewWindow, title: Option<String>, default_path: Option<String>) -> tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
    let mut dialog = window.dialog().file().set_parent(window);
    if let Some(title) = title {
        dialog = dialog.set_title(title);
    }
    if let Some(default) = default_path.filter(|value| !value.is_empty()) {
        let path = PathBuf::from(&default);
        if path.is_dir() {
            dialog = dialog.set_directory(path);
        } else {
            if let Some(parent) = path.parent().filter(|parent| parent.is_dir()) {
                dialog = dialog.set_directory(parent);
            }
            if let Some(name) = path.file_name() {
                dialog = dialog.set_file_name(name.to_string_lossy());
            }
        }
    }
    dialog
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|error| error.to_string())
}

pub async fn pick_folders(window: &WebviewWindow, title: Option<String>, default_path: Option<String>, multiple: bool) -> Result<Option<Vec<String>>, String> {
    let dialog = file_dialog(window, title, default_path);
    blocking(move || {
        if multiple {
            dialog.blocking_pick_folders().map(|paths| paths.into_iter().filter_map(path_string).collect())
        } else {
            dialog.blocking_pick_folder().and_then(path_string).map(|path| vec![path])
        }
    })
    .await
}

pub async fn pick_files(window: &WebviewWindow, title: Option<String>, default_path: Option<String>, multiple: bool, filters: Option<(String, Vec<String>)>) -> Result<Option<Vec<String>>, String> {
    let mut dialog = file_dialog(window, title, default_path);
    if let Some((name, extensions)) = filters {
        let refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        dialog = dialog.add_filter(name, &refs);
    }
    blocking(move || {
        if multiple {
            dialog.blocking_pick_files().map(|paths| paths.into_iter().filter_map(path_string).collect())
        } else {
            dialog.blocking_pick_file().and_then(path_string).map(|path| vec![path])
        }
    })
    .await
}

pub async fn save_file(window: &WebviewWindow, title: Option<String>, default_path: Option<String>, json_filter: bool) -> Result<Option<String>, String> {
    let mut dialog = file_dialog(window, title, default_path);
    if json_filter {
        dialog = dialog.add_filter("JSON", &["json"]);
    }
    blocking(move || dialog.blocking_save_file().and_then(path_string)).await
}

fn opts(args: &[Value]) -> Value {
    arg(args, 0)
}

fn opt_str(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

fn opt_bool(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn require_local_absolute(path: &str) -> bool {
    Path::new(path).is_absolute() && !crate::platform::is_unc_path(path)
}

async fn open_path(path: String, launcher: Option<String>) -> Reply {
    if !require_local_absolute(&path) {
        return Err("open-path requires a local absolute path".into());
    }
    let platform = crate::identity::platform();
    if let Some(name) = &launcher {
        if !files::is_open_with_app(name, platform) {
            return Err("Unknown application".into());
        }
    }
    let meta = std::fs::metadata(&path).map_err(|error| error.to_string())?;
    let Some(name) = launcher else {
        files::open_or_reveal(Path::new(&path));
        return Ok(json!(""));
    };
    if !meta.is_dir() {
        return Err("open-path with an application requires a directory".into());
    }
    let resolved = if cfg!(target_os = "macos") { Some(name.clone()) } else { files::resolve_app_path(&name).await };
    let resolved = resolved.filter(|value| cfg!(target_os = "macos") || Path::new(value).is_absolute());
    let Some(resolved) = resolved else { return Err("Unknown application".into()) };
    let system_root = std::env::var("SystemRoot").ok();
    let launch = files::open_with_launch(&name, &path, &resolved, platform, system_root.as_deref())?;
    let mut command = tokio::process::Command::new(&launch.command);
    command.args(&launch.args);
    if let Some(cwd) = &launch.cwd {
        command.current_dir(cwd);
    }
    crate::platform::hide_console(&mut command);
    let status = command.status().await.map_err(|error| error.to_string())?;
    if !status.success() {
        return Err(format!("Command failed: {}", launch.command));
    }
    ok()
}

fn choose_vault_result(folder: PathBuf, current: PathBuf) -> Value {
    let shown = folder.to_string_lossy().to_string();
    if files::inside_code_folder(&folder, &paths().home) {
        return json!({ "error": "inside_workspace", "folder": shown });
    }
    match files::move_vault(&current, &folder) {
        VaultMove::Failed(error) => json!({ "error": error, "folder": shown }),
        VaultMove::Moved { previous } => {
            settings().set(VAULT_FOLDER_KEY, json!(shown));
            app::set_env("TENON_VAULT_DIR", &shown);
            let mut result = json!({ "folder": shown, "restartRequired": folder != current });
            if let Some(previous) = previous {
                result["previous"] = json!(previous.to_string_lossy());
            }
            result
        }
    }
}

fn read_store(name: &str, key: &str) -> Value {
    match renderer_store().get(name, key) {
        None | Some(Value::Null) => Value::Null,
        Some(Value::String(text)) => Value::String(text),
        Some(other) => Value::String(other.to_string()),
    }
}

fn session_export(input: &Value) -> Result<(String, String), String> {
    let filename = opt_str(input, "filename").ok_or("Invalid session export")?;
    let json = opt_str(input, "json").ok_or("Invalid session export")?;
    files::validate_session_export(&filename, &json)?;
    Ok((filename, json))
}

pub async fn dispatch(app: AppHandle, window: WebviewWindow, channel: String, args: Vec<Value>) -> Reply {
    trusted(&window)?;
    let label = window.label().to_string();
    match channel.as_str() {
        "kill-sidecar" => {
            app::kill_sidecar().await;
            ok()
        }
        "await-initialization" => app::await_initialization().await,
        "consume-initial-deep-links" => Ok(json!(state().deep_links.consume(&label))),
        "get-default-server-url" => Ok(settings().get_string(DEFAULT_SERVER_URL_KEY).map(Value::String).unwrap_or(Value::Null)),
        "set-default-server-url" => {
            match arg_str(&args, 0).filter(|url| !url.is_empty()) {
                Some(url) => settings().set(DEFAULT_SERVER_URL_KEY, json!(url)),
                None => settings().delete(DEFAULT_SERVER_URL_KEY),
            }
            ok()
        }
        "is-first-launch-onboarding-pending" => Ok(json!(app::onboarding_pending())),
        "finish-first-launch-onboarding" => Ok(json!(app::finish_onboarding(arg(&args, 0) == Value::Bool(true))?)),
        "is-old-layout-eligible" => Ok(json!(settings().get(store::OLD_LAYOUT_ELIGIBLE_KEY) == Some(Value::Bool(true)))),
        "get-display-backend" | "set-display-backend" => ok(),
        "check-app-exists" => Ok(json!(files::check_app_exists(&arg_str(&args, 0).unwrap_or_default()).await)),
        "resolve-app-path" => Ok(json!(files::resolve_app_path(&arg_str(&args, 0).unwrap_or_default()).await)),
        "updater-subscribe" => {
            let _ = window.emit_to(&label, "updater-state", json!({ "status": "disabled" }));
            ok()
        }
        "updater-unsubscribe" => ok(),
        "updater-check" => Ok(json!({ "status": "disabled" })),
        "updater-install" => Err("Update is not ready to install".into()),
        "set-background-color" => {
            windows::set_background_color(&app, &arg_str(&args, 0).unwrap_or_default());
            ok()
        }
        "widget-toggle" => {
            ui::toggle_widget(&app);
            ok()
        }
        "widget-hide" => {
            ui::hide_widget(&app);
            ok()
        }
        "widget-resize" => {
            ui::resize_widget(&app, arg(&args, 0).as_f64().unwrap_or(f64::NAN));
            ok()
        }
        "widget-open-in-app" => {
            ui::open_in_app(&app, &arg_str(&args, 0).unwrap_or_default());
            ok()
        }
        "export-debug-logs" => {
            let path = blocking(logging::export_debug_logs).await??;
            Ok(json!(path.to_string_lossy()))
        }
        "set-force-focus" => ok(),
        "record-fatal-renderer-error" => {
            logging::write("renderer", "fatal renderer error", arg(&args, 0), Level::Error);
            ok()
        }
        "record-startup-milestone" => {
            let name = arg_str(&args, 0).unwrap_or_default();
            let since = arg(&args, 1).as_f64().filter(|value| value.is_finite());
            if let (true, Some(since)) = (name == "first-route" || name == "bootstrap-settled", since) {
                logging::write(
                    "main",
                    "startup milestone",
                    json!({ "name": name, "sinceNavigation": since, "sinceProcessStart": logging::since_process_start() as u64 }),
                    Level::Info,
                );
            }
            ok()
        }
        "set-native-translations" => {
            let (locale, messages) = crate::translations::parse_bundle(&arg(&args, 0)).ok_or("Invalid native translation bundle")?;
            if crate::translations::set(locale, messages) {
                ui::create_menu(&app);
                ui::refresh_tray(&app);
            }
            ok()
        }
        "store-get" | "store-set" | "store-delete" | "store-clear" | "store-keys" | "store-length" => {
            let name = arg_str(&args, 0).unwrap_or_default();
            store::assert_store_name(&name)?;
            let key = || -> Result<String, String> {
                let key = arg_str(&args, 1).unwrap_or_default();
                store::assert_store_key(&key)?;
                Ok(key)
            };
            match channel.as_str() {
                "store-get" => Ok(read_store(&name, &key()?)),
                "store-set" => {
                    let value = arg_str(&args, 2).ok_or("Invalid store value")?;
                    renderer_store().set(&name, &key()?, Value::String(value));
                    ok()
                }
                "store-delete" => {
                    renderer_store().delete(&name, &key()?);
                    store::remove_store_file_if_empty(&name);
                    ok()
                }
                "store-clear" => {
                    renderer_store().clear(&name);
                    store::remove_store_file_if_empty(&name);
                    ok()
                }
                "store-keys" => Ok(json!(renderer_store().keys(&name))),
                _ => Ok(json!(renderer_store().keys(&name).len())),
            }
        }
        "draft-get" => Ok(json!(state().drafts.get(&crate::drafts::require_key(&arg(&args, 0))?))),
        "draft-set" => {
            let key = crate::drafts::require_key(&arg(&args, 0))?;
            let value = crate::drafts::require_value(&arg(&args, 1))?;
            state().drafts.set(key, Some(value));
            ok()
        }
        "draft-delete" => {
            state().drafts.set(crate::drafts::require_key(&arg(&args, 0))?, None);
            ok()
        }
        "open-directory-picker" => {
            let options = opts(&args);
            let multiple = opt_bool(&options, "multiple");
            let title = opt_str(&options, "title").or_else(|| Some(t("desktop.dialog.chooseFolder")));
            let picked = pick_folders(&window, title, opt_str(&options, "defaultPath"), multiple).await?;
            Ok(match picked {
                None => Value::Null,
                Some(paths) if multiple => json!(paths),
                Some(paths) => paths.into_iter().next().map(Value::String).unwrap_or(Value::Null),
            })
        }
        "get-vault-folder" => Ok(json!({
            "folder": app::vault_dir().to_string_lossy(),
            "chosen": settings().get_string(VAULT_FOLDER_KEY).is_some(),
        })),
        "choose-vault-folder" => {
            let current = app::vault_dir();
            let picked = pick_folders(&window, Some(t("desktop.dialog.chooseFolder")), Some(current.to_string_lossy().to_string()), false).await?;
            let Some(chosen) = picked.and_then(|paths| paths.into_iter().next()) else { return Ok(Value::Null) };
            let folder = files::vault_folder(Some(&chosen), &paths().documents);
            Ok(blocking(move || choose_vault_result(folder, current)).await?)
        }
        "open-file-picker" => {
            let options = opts(&args);
            let extensions: Vec<String> = options
                .get("extensions")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            let filters = (!extensions.is_empty()).then(|| (t("desktop.dialog.files"), extensions));
            let title = opt_str(&options, "title").or_else(|| Some(t("desktop.dialog.chooseFile")));
            let picked = pick_files(&window, title, opt_str(&options, "defaultPath"), opt_bool(&options, "multiple"), filters).await?;
            let Some(picked) = picked else { return Ok(Value::Null) };
            let sizes: Vec<u64> = picked.iter().map(|path| std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)).collect();
            let inline = files::plan_attachments(&sizes);
            let entries: Vec<Value> = picked
                .iter()
                .zip(sizes.iter().zip(inline.iter()))
                .map(|(path, (size, inline))| {
                    let name = Path::new(path).file_name().map(|name| name.to_string_lossy().to_string()).unwrap_or_default();
                    json!({ "path": path, "name": name, "size": size, "inline": inline })
                })
                .collect();
            let allowed = picked.iter().zip(inline.iter()).filter(|(_, inline)| **inline).map(|(path, _)| path.clone()).collect();
            let token = state().picked.add(&label, allowed);
            Ok(json!({ "token": token, "files": entries }))
        }
        "release-picked-files" => {
            state().picked.release(&label, &arg_str(&args, 0).unwrap_or_default());
            ok()
        }
        "save-file-picker" => {
            let options = opts(&args);
            let title = opt_str(&options, "title").or_else(|| Some(t("desktop.dialog.saveFile")));
            Ok(json!(save_file(&window, title, opt_str(&options, "defaultPath"), false).await?))
        }
        "save-session-export" => {
            let (filename, json) = session_export(&arg(&args, 0))?;
            let Some(destination) = save_file(&window, Some(t("desktop.dialog.saveFile")), Some(filename), true).await? else {
                return Ok(json!(false));
            };
            crate::platform::write_private(Path::new(&destination), json.as_bytes()).map_err(|error| error.to_string())?;
            Ok(json!(true))
        }
        "open-external" => {
            windows::open_external_url(&arg_str(&args, 0).unwrap_or_default());
            ok()
        }
        "open-local-file" => {
            windows::open_local_file_url(&arg_str(&args, 0).unwrap_or_default());
            ok()
        }
        "file-viewer-url" => {
            let (Some(directory), Some(path)) = (arg_str(&args, 0), arg_str(&args, 1)) else { return ok() };
            Ok(json!(blocking(move || crate::file_viewer::viewer_url(&directory, &path)).await?))
        }
        "open-path" => {
            let Some(path) = arg_str(&args, 0) else { return Err("open-path requires a local absolute path".into()) };
            let launcher = match arg(&args, 1) {
                Value::Null => None,
                Value::String(name) if !name.is_empty() => Some(name),
                Value::String(_) => None,
                _ => return Err("Unknown application".into()),
            };
            open_path(path, launcher).await
        }
        "reveal-path" => {
            let Some(path) = arg_str(&args, 0).filter(|path| require_local_absolute(path)) else { return Ok(json!(false)) };
            if !Path::new(&path).exists() {
                return Ok(json!(false));
            }
            let _ = crate::platform::reveal(Path::new(&path));
            Ok(json!(true))
        }
        "get-window-id" => windows::window_id(&label).map(Value::String).ok_or_else(|| "Window ID not found".into()),
        "get-window-focused" => Ok(json!(window.is_focused().unwrap_or(false))),
        "get-window-fullscreen" => Ok(json!(window.is_fullscreen().unwrap_or(false))),
        "set-window-focus" => {
            let _ = window.set_focus();
            ok()
        }
        "show-window" => {
            let _ = window.show();
            ok()
        }
        "relaunch" => {
            let app = app.clone();
            let _ = blocking(move || app::relaunch(&app)).await;
            ok()
        }
        "confirm-quit" => {
            let app = app.clone();
            Ok(json!(blocking(move || windows::confirm_quit(&app)).await?))
        }
        "set-unsaved-changes" => {
            windows::set_unsaved(&label, arg(&args, 0) == Value::Bool(true));
            ok()
        }
        "get-zoom-factor" => Ok(json!(windows::zoom_factor(&label))),
        "set-zoom-factor" => {
            let factor = arg(&args, 0).as_f64().filter(|value| value.is_finite()).ok_or("Invalid zoom factor")?;
            windows::set_zoom(&window, factor);
            ok()
        }
        "get-pinch-zoom-enabled" => Ok(json!(windows::get_pinch_zoom_enabled())),
        "set-pinch-zoom-enabled" => {
            windows::set_pinch_zoom_enabled(&app, arg(&args, 0) == Value::Bool(true));
            ok()
        }
        "set-titlebar" => {
            windows::set_titlebar(&window, arg(&args, 0));
            ok()
        }
        "get-titlebar-overlay" => Ok(windows::titlebar_overlay(&window)),
        "run-desktop-menu-action" => {
            let action = arg_str(&args, 0).unwrap_or_default();
            let target = window.clone();
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || ui::run_action(&handle, Some(target), &action));
            ok()
        }
        "window-control" => {
            match arg_str(&args, 0).as_deref() {
                Some("minimize") => drop(window.minimize()),
                Some("toggle-maximize") => {
                    if window.is_maximized().unwrap_or(false) {
                        let _ = window.unmaximize();
                    } else {
                        let _ = window.maximize();
                    }
                }
                Some("close") => drop(window.close()),
                Some("drag") => drop(window.start_dragging()),
                _ => {}
            }
            ok()
        }
        "get-window-maximized" => Ok(json!(window.is_maximized().unwrap_or(false))),
        _ => services::dispatch(app, window, channel, args).await,
    }
}

#[tauri::command]
pub async fn ipc(app: AppHandle, webview: Webview, channel: String, args: Vec<Value>) -> Reply {
    let window = sender(&app, &webview)?;
    dispatch(app, window, channel, args).await
}

#[tauri::command]
pub async fn ipc_bytes(app: AppHandle, webview: Webview, channel: String, args: Vec<Value>) -> Result<Response, String> {
    let window = sender(&app, &webview)?;
    trusted(&window)?;
    let label = window.label().to_string();
    let bytes = match channel.as_str() {
        "draft-blob-get" => {
            let id = crate::drafts::require_key(&arg(&args, 0))?;
            state().drafts.get_blob(&id).unwrap_or_default()
        }
        "read-picked-file" => {
            let token = arg_str(&args, 0).unwrap_or_default();
            let path = arg_str(&args, 1).unwrap_or_default();
            blocking(move || state().picked.read(&label, &token, &path)).await??
        }
        "read-clipboard-image" => blocking(crate::services::clipboard_png).await?.unwrap_or_default(),
        _ => return Err(format!("Unknown channel {channel}")),
    };
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn ipc_has_blob(app: AppHandle, webview: Webview, id: String) -> Result<bool, String> {
    let window = sender(&app, &webview)?;
    trusted(&window)?;
    Ok(state().drafts.get_blob(&id).is_some())
}

#[tauri::command]
pub async fn ipc_raw(app: AppHandle, webview: Webview, request: Request<'_>) -> Reply {
    let window = sender(&app, &webview)?;
    trusted(&window)?;
    let channel = request
        .headers()
        .get("tenon-channel")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let InvokeBody::Raw(bytes) = request.body() else { return Err("Expected binary payload".into()) };
    match channel.as_str() {
        "draft-blob-put" => Ok(json!(state().drafts.put_blob(bytes)?)),
        "dictation-transcribe" => services::transcribe(app, bytes.clone()).await,
        _ => Err(format!("Unknown channel {channel}")),
    }
}

pub fn emit(window: &WebviewWindow, event: &str, payload: Value) {
    let _ = window.emit_to(window.label(), event, payload);
}

pub fn emit_all(app: &AppHandle, event: &str, payload: Value) {
    for window in crate::windows::all_windows(app).iter() {
        emit(window, event, payload.clone());
    }
}

pub fn emit_label(app: &AppHandle, label: &str, event: &str, payload: Value) {
    if let Some(window) = crate::windows::lookup(&app, label) {
        emit(&window, event, payload);
    }
}
