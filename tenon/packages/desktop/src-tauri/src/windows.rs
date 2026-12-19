use crate::identity::paths;
use crate::logging::{self, Level};
use crate::store::{settings, PINCH_ZOOM_ENABLED_KEY, WINDOW_IDS_KEY};
use crate::translations::t;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

pub const WIDGET_LABEL: &str = "widget";
pub const MAIN_PREFIX: &str = "main-";
pub const WIDGET_WIDTH: f64 = 344.0;
const TITLEBAR_HEIGHT: f64 = 40.0;
const MIN_ZOOM: f64 = 0.2;
const MAX_ZOOM: f64 = 10.0;

pub const BRIDGE_SCRIPT: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../out/bridge/bridge.js"));

#[derive(Default)]
struct Registry {
    windows: Vec<String>,
    last_focused: Option<String>,
    quitting: bool,
}

#[derive(Default)]
pub struct WindowManager {
    registry: Mutex<Registry>,
    unsaved: Mutex<HashSet<String>>,
    unload_allowed: Mutex<bool>,
    zoom: Mutex<HashMap<String, f64>>,
    titlebar: Mutex<HashMap<String, Value>>,
    background: Mutex<Option<String>>,
    told_background: Mutex<bool>,
    hidden_to_background: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
    loaded: Mutex<HashSet<String>>,
    shown: Mutex<HashSet<String>>,
    pending: Mutex<HashMap<String, Vec<(String, Value)>>>,
    fullscreen: Mutex<HashMap<String, bool>>,
}

pub fn manager() -> &'static WindowManager {
    static MANAGER: OnceLock<WindowManager> = OnceLock::new();
    MANAGER.get_or_init(WindowManager::default)
}

fn handles() -> std::sync::MutexGuard<'static, HashMap<String, WebviewWindow>> {
    static HANDLES: OnceLock<Mutex<HashMap<String, WebviewWindow>>> = OnceLock::new();
    HANDLES.get_or_init(Default::default).lock().expect("window lock")
}

fn track(window: &WebviewWindow) {
    let label = window.label().to_string();
    handles().insert(label.clone(), window.clone());
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            handles().remove(&label);
        }
    });
}

pub fn lookup(app: &AppHandle, label: &str) -> Option<WebviewWindow> {
    app.get_webview_window(label).or_else(|| handles().get(label).cloned())
}

pub fn all_windows(app: &AppHandle) -> Vec<WebviewWindow> {
    let mut found: HashMap<String, WebviewWindow> = app.webview_windows();
    for (label, window) in handles().iter() {
        found.entry(label.clone()).or_insert_with(|| window.clone());
    }
    found.into_values().collect()
}

pub fn window_id(label: &str) -> Option<String> {
    if label == WIDGET_LABEL {
        return Some(WIDGET_LABEL.to_string());
    }
    label.strip_prefix(MAIN_PREFIX).map(str::to_string)
}

pub fn send_when_loaded(window: &WebviewWindow, event: &str, payload: Value) {
    let label = window.label().to_string();
    if manager().loaded.lock().expect("window lock").contains(&label) {
        let _ = window.emit_to(&label, event, payload);
        return;
    }
    manager().pending.lock().expect("window lock").entry(label).or_default().push((event.to_string(), payload));
}

fn page_load(window: &tauri::Webview, payload: &tauri::webview::PageLoadPayload<'_>) {
    let label = window.label().to_string();
    match payload.event() {
        tauri::webview::PageLoadEvent::Started => {
            manager().loaded.lock().expect("window lock").remove(&label);
            set_unsaved(&label, false);
            crate::app::forget_deep_links(&label);
        }
        tauri::webview::PageLoadEvent::Finished => {
            manager().loaded.lock().expect("window lock").insert(label.clone());
            let Some(window) = lookup(&window.app_handle(), &label) else { return };
            let first = manager().shown.lock().expect("window lock").insert(label.clone());
            if first && is_main(&label) {
                logging::write(
                    "main",
                    "window ready to show",
                    json!({ "sinceProcessStart": logging::since_process_start() as u64 }),
                    Level::Info,
                );
                let _ = window.show();
            }
            let queued = manager().pending.lock().expect("window lock").remove(&label).unwrap_or_default();
            for (event, payload) in queued {
                let _ = window.emit_to(&label, &event, payload);
            }
        }
    }
}

pub fn is_main(label: &str) -> bool {
    label.starts_with(MAIN_PREFIX)
}

fn persisted_ids() -> Vec<String> {
    settings()
        .get(WINDOW_IDS_KEY)
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .filter_map(|value| value.as_str().filter(|id| !id.is_empty()).map(str::to_string))
        .collect()
}

fn write_ids(ids: &[String]) {
    settings().set(WINDOW_IDS_KEY, json!(ids));
}

fn safe_id(id: &str) -> String {
    id.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '-' }).collect()
}

fn window_state_file(id: &str) -> std::path::PathBuf {
    paths().user_data.join(format!("window-state-{}.json", safe_id(id)))
}

fn window_data_file(id: &str) -> String {
    format!("tenon.window.{}.dat", safe_id(id))
}

#[derive(Serialize, Deserialize, Default, Clone, Copy)]
#[serde(rename_all = "camelCase")]
struct WindowState {
    #[serde(skip_serializing_if = "Option::is_none")]
    x: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    y: Option<i32>,
    width: f64,
    height: f64,
    #[serde(default)]
    is_maximized: bool,
    #[serde(default)]
    is_full_screen: bool,
}

fn read_state(id: &str, width: f64, height: f64) -> WindowState {
    std::fs::read_to_string(window_state_file(id))
        .ok()
        .and_then(|raw| serde_json::from_str::<WindowState>(&raw).ok())
        .filter(|state| state.width > 0.0 && state.height > 0.0)
        .unwrap_or(WindowState { width, height, ..Default::default() })
}

fn save_state(window: &WebviewWindow, id: &str) {
    let maximized = window.is_maximized().unwrap_or(false);
    let full_screen = window.is_fullscreen().unwrap_or(false);
    let previous = read_state(id, 1280.0, 800.0);
    let state = if maximized || full_screen {
        WindowState { is_maximized: maximized, is_full_screen: full_screen, ..previous }
    } else {
        let scale = window.scale_factor().unwrap_or(1.0);
        let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) else { return };
        WindowState {
            x: Some((position.x as f64 / scale).round() as i32),
            y: Some((position.y as f64 / scale).round() as i32),
            width: (size.width as f64 / scale).round(),
            height: (size.height as f64 / scale).round(),
            is_maximized: false,
            is_full_screen: false,
        }
    };
    if let Ok(text) = serde_json::to_string(&state) {
        let _ = std::fs::write(window_state_file(id), text);
    }
}

fn visible_on_some_monitor(app: &AppHandle, state: &WindowState) -> bool {
    let (Some(x), Some(y)) = (state.x, state.y) else { return false };
    app.available_monitors().unwrap_or_default().iter().any(|monitor| {
        let scale = monitor.scale_factor();
        let origin = monitor.position();
        let size = monitor.size();
        let left = origin.x as f64 / scale;
        let top = origin.y as f64 / scale;
        let right = left + size.width as f64 / scale;
        let bottom = top + size.height as f64 / scale;
        (x as f64) < right && (x as f64 + state.width) > left && (y as f64) < bottom && (y as f64 + state.height) > top
    })
}

pub fn renderer_url(page: &str) -> url::Url {
    if !crate::identity::identity().packaged {
        if let Ok(dev) = std::env::var("TENON_RENDERER_URL") {
            if let Ok(base) = url::Url::parse(&dev) {
                if let Ok(joined) = base.join(page) {
                    return joined;
                }
            }
        }
    }
    let origin = if cfg!(windows) { "http://oc.localhost" } else { "oc://renderer" };
    url::Url::parse(&format!("{origin}/{page}")).expect("renderer URL is valid")
}

pub fn is_renderer_url(url: &url::Url) -> bool {
    if url.scheme() == "oc" && url.host_str() == Some("renderer") {
        return true;
    }
    if url.scheme() == "http" && url.host_str() == Some("oc.localhost") {
        return true;
    }
    if crate::identity::identity().packaged {
        return false;
    }
    std::env::var("TENON_RENDERER_URL")
        .ok()
        .and_then(|dev| url::Url::parse(&dev).ok())
        .is_some_and(|dev| dev.origin() == url.origin())
}

#[cfg(windows)]
fn guard_frames(window: &WebviewWindow) {
    let _ = window.with_webview(|webview| unsafe {
        use webview2_com::NavigationStartingEventHandler;
        let Ok(core) = webview.controller().CoreWebView2() else { return };
        let mut token = Default::default();
        let handler = NavigationStartingEventHandler::create(Box::new(|_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut uri = ::windows::core::PWSTR::null();
            args.Uri(&mut uri)?;
            let text = webview2_com::take_pwstr(uri);
            let allowed = url::Url::parse(&text)
                .map(|url| is_subframe_document(&url) || crate::file_viewer::is_frame_url(&url))
                .unwrap_or(false);
            if !allowed {
                args.SetCancel(true)?;
                logging::write(
                    "window",
                    "blocked subframe navigation",
                    json!({ "url": crate::platform::redact_url(&text) }),
                    Level::Warn,
                );
            }
            Ok(())
        }));
        let _ = core.add_FrameNavigationStarting(&handler, &mut token);
    });
}

#[cfg(not(windows))]
fn guard_frames(_window: &WebviewWindow) {}

fn is_subframe_document(url: &url::Url) -> bool {
    let text = url.as_str();
    text == "about:blank" || text == "about:srcdoc" || text.starts_with("about:srcdoc#")
}

pub fn default_background(app: &AppHandle) -> tauri::window::Color {
    let dark = lookup(&app, WIDGET_LABEL)
        .or_else(|| all_windows(app).into_iter().next())
        .and_then(|window| window.theme().ok())
        .map(|theme| theme == tauri::Theme::Dark)
        .unwrap_or(false);
    if dark {
        tauri::window::Color(0x12, 0x12, 0x12, 0xff)
    } else {
        tauri::window::Color(0xf8, 0xf8, 0xf8, 0xff)
    }
}

pub fn parse_color(value: &str) -> Option<tauri::window::Color> {
    let hex = value.trim().strip_prefix('#')?;
    let digits: Vec<u8> = match hex.len() {
        3 | 4 => hex.chars().map(|c| u8::from_str_radix(&c.to_string().repeat(2), 16).ok()).collect::<Option<_>>()?,
        6 | 8 => (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok()).collect::<Option<_>>()?,
        _ => return None,
    };
    Some(tauri::window::Color(digits[0], digits[1], digits[2], *digits.get(3).unwrap_or(&0xff)))
}

pub fn create_main_window(app: &AppHandle, id: Option<String>) -> tauri::Result<WebviewWindow> {
    let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let label = format!("{MAIN_PREFIX}{id}");
    if let Some(existing) = lookup(&app, &label) {
        return Ok(existing);
    }
    let mut state = read_state(&id, 1280.0, 800.0);
    if !visible_on_some_monitor(app, &state) {
        state.x = None;
        state.y = None;
    }
    let background = manager()
        .background
        .lock()
        .expect("window lock")
        .as_deref()
        .and_then(parse_color)
        .unwrap_or_else(|| default_background(app));
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::CustomProtocol(renderer_url("index.html")))
        .title("Tenon Workbench")
        .inner_size(state.width, state.height)
        .visible(false)
        .background_color(background)
        .initialization_script(BRIDGE_SCRIPT)
        .on_page_load(|webview, payload| page_load(webview.as_ref(), &payload))
        .on_navigation(navigation_policy)
        .on_new_window(|url, _| {
            if !is_renderer_url(&url) {
                open_external_url(url.as_str());
            }
            tauri::webview::NewWindowResponse::Deny
        });
    if let (Some(x), Some(y)) = (state.x, state.y) {
        builder = builder.position(x as f64, y as f64);
    } else {
        builder = builder.center();
    }
    if cfg!(windows) {
        builder = builder.decorations(false).disable_drag_drop_handler();
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(14.0, 14.0));
    }
    if let Ok(icon) = tauri::image::Image::from_path(icon_path(app)) {
        builder = builder.icon(icon)?;
    }
    let window = builder.build()?;
    track(&window);
    guard_frames(&window);
    if state.is_maximized {
        let _ = window.maximize();
    }
    if state.is_full_screen {
        let _ = window.set_fullscreen(true);
    }
    register(&window, &id);
    manager().zoom.lock().expect("window lock").insert(label.clone(), 1.0);
    wire_main_events(app, &window, id);
    Ok(window)
}

fn navigation_policy(url: &url::Url) -> bool {
    if is_renderer_url(url) || is_subframe_document(url) || crate::file_viewer::is_frame_url(url) {
        return true;
    }
    if url.scheme() == "blob" || url.scheme() == "data" {
        return true;
    }
    open_external_url(url.as_str());
    false
}

fn register(window: &WebviewWindow, id: &str) {
    let mut registry = manager().registry.lock().expect("window lock");
    registry.windows.push(id.to_string());
    let mut ids = persisted_ids();
    if !ids.iter().any(|item| item == id) {
        ids.push(id.to_string());
        write_ids(&ids);
    }
    let _ = window;
}

fn wire_main_events(app: &AppHandle, window: &WebviewWindow, id: String) {
    let handle = app.clone();
    let label = window.label().to_string();
    window.on_window_event(move |event| {
        let Some(window) = lookup(&handle, &label) else { return };
        match event {
            WindowEvent::Focused(true) => {
                manager().registry.lock().expect("window lock").last_focused = Some(id.clone());
            }
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                save_state(&window, &id);
                let full = window.is_fullscreen().unwrap_or(false);
                let previous = manager().fullscreen.lock().expect("window lock").insert(window.label().to_string(), full);
                if previous.is_some_and(|value| value != full) {
                    let _ = window.emit_to(window.label(), "window-fullscreen-changed", full);
                }
            }
            WindowEvent::CloseRequested { api, .. } => {
                if !confirm_leave(&window) {
                    api.prevent_close();
                    return;
                }
                let other_visible = main_windows(&handle)
                    .iter()
                    .filter(|other| other.label() != window.label() && other.is_visible().unwrap_or(false))
                    .count();
                let quitting = manager().registry.lock().expect("window lock").quitting;
                if !quitting && other_visible == 0 {
                    api.prevent_close();
                    let _ = window.hide();
                    if let Some(notify) = manager().hidden_to_background.lock().expect("window lock").as_ref() {
                        notify();
                    }
                    return;
                }
                save_state(&window, &id);
            }
            WindowEvent::Destroyed => {
                closed(&handle, &id);
                for set in [&manager().loaded, &manager().shown] {
                    set.lock().expect("window lock").remove(window.label());
                }
                crate::app::forget_deep_links(window.label());
                manager().unsaved.lock().expect("window lock").remove(window.label());
                if cfg!(target_os = "macos") || !main_windows(&handle).is_empty() {
                    return;
                }
                for other in all_windows(&handle) {
                    let _ = other.destroy();
                }
            }
            _ => {}
        }
    });
}

fn closed(app: &AppHandle, id: &str) {
    let mut registry = manager().registry.lock().expect("window lock");
    registry.windows.retain(|item| item != id);
    if registry.last_focused.as_deref() == Some(id) {
        registry.last_focused = registry.windows.first().cloned();
    }
    if registry.quitting || registry.windows.is_empty() {
        return;
    }
    drop(registry);
    write_ids(&persisted_ids().into_iter().filter(|item| item != id).collect::<Vec<_>>());
    let _ = std::fs::remove_file(window_state_file(id));
    crate::store::remove_store_file(&window_data_file(id));
    let _ = app;
}

pub fn main_windows(app: &AppHandle) -> Vec<WebviewWindow> {
    let mut windows: Vec<WebviewWindow> =
        all_windows(app).into_iter().filter(|window| is_main(window.label())).collect();
    windows.sort_by_key(|window| window.label().to_string());
    windows
}

pub fn last_focused_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(focused) = main_windows(app).into_iter().find(|window| window.is_focused().unwrap_or(false)) {
        return Some(focused);
    }
    let id = manager().registry.lock().expect("window lock").last_focused.clone()?;
    lookup(&app, &format!("{MAIN_PREFIX}{id}"))
}

pub fn focused_window(app: &AppHandle) -> Option<WebviewWindow> {
    all_windows(app).into_iter().find(|window| window.is_focused().unwrap_or(false))
}

pub fn restore_main_windows(app: &AppHandle) -> Vec<WebviewWindow> {
    let ids = persisted_ids();
    let ids = if ids.is_empty() { vec![uuid::Uuid::new_v4().to_string()] } else { ids };
    ids.into_iter().filter_map(|id| create_main_window(app, Some(id)).ok()).collect()
}

pub fn show_main_windows(app: &AppHandle) {
    let windows = main_windows(app);
    if windows.is_empty() {
        restore_main_windows(app);
        return;
    }
    for window in &windows {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.show();
    }
    let target = last_focused_window(app).filter(|window| windows.iter().any(|item| item.label() == window.label()));
    if let Some(window) = target.or_else(|| windows.first().cloned()) {
        let _ = window.set_focus();
    }
}

pub fn set_quitting(quitting: bool) {
    manager().registry.lock().expect("window lock").quitting = quitting;
    if !quitting {
        *manager().unload_allowed.lock().expect("window lock") = false;
    }
}

pub fn skip_unload_prompts() {
    *manager().unload_allowed.lock().expect("window lock") = true;
}

pub fn set_unsaved(label: &str, unsaved: bool) {
    let mut set = manager().unsaved.lock().expect("window lock");
    if unsaved {
        set.insert(label.to_string());
    } else {
        set.remove(label);
    }
}

fn ask_leave(window: &WebviewWindow) -> bool {
    if !window.is_visible().unwrap_or(true) {
        let _ = window.show();
    }
    window
        .dialog()
        .message(t("secondBrain.desktop.unsaved.detail"))
        .title(t("secondBrain.desktop.unsaved.message"))
        .kind(MessageDialogKind::Warning)
        .parent(window)
        .buttons(MessageDialogButtons::OkCancelCustom(
            t("secondBrain.desktop.unsaved.leave"),
            t("secondBrain.desktop.unsaved.stay"),
        ))
        .blocking_show()
}

pub fn confirm_leave(window: &WebviewWindow) -> bool {
    if *manager().unload_allowed.lock().expect("window lock") {
        return true;
    }
    if !manager().unsaved.lock().expect("window lock").contains(window.label()) {
        return true;
    }
    let leave = ask_leave(window);
    if leave {
        set_unsaved(window.label(), false);
    }
    leave
}

pub fn confirm_quit(app: &AppHandle) -> bool {
    if *manager().unload_allowed.lock().expect("window lock") {
        return true;
    }
    let unsaved = manager().unsaved.lock().expect("window lock").iter().next().cloned();
    if let Some(window) = unsaved.and_then(|label| lookup(&app, &label)) {
        if !ask_leave(&window) {
            return false;
        }
    }
    *manager().unload_allowed.lock().expect("window lock") = true;
    true
}

pub fn set_hidden_to_background(handler: impl Fn() + Send + Sync + 'static) {
    *manager().hidden_to_background.lock().expect("window lock") = Some(Box::new(handler));
}

pub fn should_tell_background() -> bool {
    let mut told = manager().told_background.lock().expect("window lock");
    if *told {
        return false;
    }
    *told = true;
    true
}

pub fn set_background_color(app: &AppHandle, color: &str) {
    *manager().background.lock().expect("window lock") = Some(color.to_string());
    let Some(parsed) = parse_color(color) else { return };
    for window in main_windows(app) {
        let _ = window.set_background_color(Some(parsed));
    }
}

pub fn icon_path(app: &AppHandle) -> std::path::PathBuf {
    let name = if cfg!(windows) { "icon.ico" } else { "icon.png" };
    app.path()
        .resource_dir()
        .map(|dir| dir.join("icons").join(name))
        .ok()
        .filter(|path| path.exists())
        .unwrap_or_else(|| std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources/icons").join(name))
}

pub fn zoom_factor(label: &str) -> f64 {
    *manager().zoom.lock().expect("window lock").get(label).unwrap_or(&1.0)
}

pub fn set_zoom(window: &WebviewWindow, factor: f64) {
    let factor = factor.clamp(MIN_ZOOM, MAX_ZOOM);
    let _ = window.set_zoom(factor);
    manager().zoom.lock().expect("window lock").insert(window.label().to_string(), factor);
    update_titlebar(window);
}

pub fn emit_zoom(window: &WebviewWindow) {
    let _ = window.emit_to(window.label(), "zoom-factor-changed", zoom_factor(window.label()));
}

pub fn get_pinch_zoom_enabled() -> bool {
    settings().get(PINCH_ZOOM_ENABLED_KEY) == Some(Value::Bool(true))
}

pub fn set_pinch_zoom_enabled(app: &AppHandle, enabled: bool) {
    settings().set(PINCH_ZOOM_ENABLED_KEY, Value::Bool(enabled));
    for window in all_windows(app) {
        let _ = window.emit_to(window.label(), "pinch-zoom-enabled-changed", enabled);
        if !enabled && zoom_factor(window.label()) != 1.0 {
            set_zoom(&window, 1.0);
        }
        emit_zoom(&window);
    }
}

pub fn set_titlebar(window: &WebviewWindow, theme: Value) {
    manager().titlebar.lock().expect("window lock").insert(window.label().to_string(), theme.clone());
    #[cfg(target_os = "macos")]
    {
        let scheme = theme.get("scheme").or_else(|| theme.get("mode")).and_then(Value::as_str);
        let native = match scheme {
            Some("dark") => Some(tauri::Theme::Dark),
            Some("light") => Some(tauri::Theme::Light),
            _ => None,
        };
        window.app_handle().set_theme(native);
    }
    update_titlebar(window);
}

pub fn update_titlebar(window: &WebviewWindow) {
    if !cfg!(windows) {
        return;
    }
    let theme = manager().titlebar.lock().expect("window lock").get(window.label()).cloned().unwrap_or(Value::Null);
    let dark = match theme.get("mode").and_then(Value::as_str) {
        Some(mode) => mode == "dark",
        None => window.theme().map(|theme| theme == tauri::Theme::Dark).unwrap_or(false),
    };
    let height = TITLEBAR_HEIGHT.max((TITLEBAR_HEIGHT * zoom_factor(window.label())).round());
    let overlay = json!({ "symbolColor": if dark { "white" } else { "black" }, "height": height });
    let _ = window.emit_to(window.label(), "tenon-titlebar-overlay", overlay);
}

pub fn titlebar_overlay(window: &WebviewWindow) -> Value {
    let theme = manager().titlebar.lock().expect("window lock").get(window.label()).cloned().unwrap_or(Value::Null);
    let dark = match theme.get("mode").and_then(Value::as_str) {
        Some(mode) => mode == "dark",
        None => window.theme().map(|theme| theme == tauri::Theme::Dark).unwrap_or(false),
    };
    json!({
        "enabled": cfg!(windows),
        "symbolColor": if dark { "white" } else { "black" },
        "height": TITLEBAR_HEIGHT.max((TITLEBAR_HEIGHT * zoom_factor(window.label())).round()),
    })
}

pub fn create_widget_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(existing) = lookup(&app, WIDGET_LABEL) {
        return Ok(existing);
    }
    let state = read_state(WIDGET_LABEL, WIDGET_WIDTH, 240.0);
    let mut builder =
        WebviewWindowBuilder::new(app, WIDGET_LABEL, WebviewUrl::CustomProtocol(renderer_url("index.html?surface=widget")))
            .title("Tenon Workbench")
            .inner_size(WIDGET_WIDTH, 240.0)
            .visible(false)
            .decorations(false)
            .transparent(true)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .skip_taskbar(true)
            .shadow(false)
            .background_color(tauri::window::Color(0, 0, 0, 0))
            .initialization_script(BRIDGE_SCRIPT)
            .on_page_load(|webview, payload| page_load(webview.as_ref(), &payload))
            .on_navigation(navigation_policy);
    if visible_on_some_monitor(app, &state) {
        builder = builder.position(state.x.unwrap_or_default() as f64, state.y.unwrap_or_default() as f64);
    } else {
        builder = builder.center();
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder.visible_on_all_workspaces(true);
    }
    let window = builder.build()?;
    track(&window);
    guard_frames(&window);
    let handle = app.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::Moved(_) = event {
            if let Some(window) = lookup(&handle, WIDGET_LABEL) {
                save_state(&window, WIDGET_LABEL);
            }
        }
    });
    Ok(window)
}

pub fn resize_widget(window: &WebviewWindow, height: f64) {
    if !height.is_finite() {
        return;
    }
    let _ = window.set_size(LogicalSize::new(WIDGET_WIDTH, height.round().clamp(80.0, 720.0)));
}

pub fn open_external_url(value: &str) {
    match crate::platform::resolve_external_url(value) {
        Some(url) => {
            if crate::platform::open_url(&url).is_err() {
                logging::write(
                    "window",
                    "failed to open external target",
                    json!({ "url": crate::platform::redact_url(&url) }),
                    Level::Warn,
                );
            }
        }
        None => logging::write(
            "window",
            "blocked external target",
            json!({ "url": crate::platform::redact_url(value) }),
            Level::Warn,
        ),
    }
}

pub fn open_local_file_url(value: &str) {
    match crate::platform::resolve_local_file_path(value) {
        Some(path) => crate::files::open_or_reveal(&path),
        None => logging::write(
            "window",
            "blocked local file target",
            json!({ "url": crate::platform::redact_url(value) }),
            Level::Warn,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_css_hex_colors() {
        assert_eq!(parse_color("#fff").map(|c| (c.0, c.1, c.2, c.3)), Some((255, 255, 255, 255)));
        assert_eq!(parse_color(" #13101080 ").map(|c| (c.0, c.3)), Some((0x13, 0x80)));
        assert!(parse_color("rgb(0,0,0)").is_none());
    }

    #[test]
    fn sanitises_window_ids_in_file_names() {
        assert_eq!(safe_id("a/b c"), "a-b-c");
        assert_eq!(safe_id("1234-abcd"), "1234-abcd");
    }

    #[test]
    fn recognises_renderer_urls_only() {
        assert!(is_renderer_url(&url::Url::parse("oc://renderer/index.html").unwrap()));
        assert!(is_renderer_url(&url::Url::parse("http://oc.localhost/index.html").unwrap()));
        assert!(!is_renderer_url(&url::Url::parse("oc://evil/index.html").unwrap()));
        assert!(!is_renderer_url(&url::Url::parse("https://example.com").unwrap()));
    }
}
