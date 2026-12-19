use crate::logging::{self, Level};
use crate::translations::t;
use crate::windows::{self, WIDGET_LABEL};
use serde::Deserialize;
use serde_json::json;
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, Wry};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub const WIDGET_SHORTCUTS: [&str; 2] = ["CommandOrControl+Alt+Space", "CommandOrControl+Alt+W"];
pub const UPDATER_ENABLED: bool = false;
const MENU_JSON: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/gen/desktop-menu.json"));

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MenuEntry {
    #[serde(rename = "type", default)]
    kind: String,
    label_key: Option<String>,
    command: Option<String>,
    action: Option<String>,
    role: Option<String>,
    href: Option<String>,
    accelerator: Option<std::collections::HashMap<String, String>>,
    enabled: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MenuGroup {
    label_key: String,
    role: Option<String>,
    items: Option<Vec<MenuEntry>>,
}

pub fn run_action(app: &AppHandle, window: Option<WebviewWindow>, action: &str) {
    let eval = |script: &str| {
        if let Some(window) = &window {
            let _ = window.eval(script);
        }
    };
    let zoom = |delta: Option<f64>| {
        if let Some(window) = &window {
            let next = delta.map(|d| windows::zoom_factor(window.label()) + d).unwrap_or(1.0);
            windows::set_zoom(window, next);
            windows::emit_zoom(window);
        }
    };
    match action {
        "app.checkForUpdates" => crate::app::show_updater(app),
        "app.relaunch" => crate::app::relaunch(app),
        "window.new" => {
            if let Err(error) = windows::create_main_window(app, None) {
                logging::write("window", "failed to create window", json!({ "error": error.to_string() }), Level::Error);
            }
        }
        "window.close" => {
            if let Some(window) = &window {
                let _ = window.close();
            }
        }
        "window.minimize" => {
            if let Some(window) = &window {
                let _ = window.minimize();
            }
        }
        "window.toggleMaximize" => {
            if let Some(window) = &window {
                if window.is_maximized().unwrap_or(false) {
                    let _ = window.unmaximize();
                } else {
                    let _ = window.maximize();
                }
            }
        }
        "view.reload" => eval("location.reload()"),
        "view.toggleDevTools" => {
            if let Some(window) = &window {
                if window.is_devtools_open() {
                    window.close_devtools();
                } else {
                    window.open_devtools();
                }
            }
        }
        "view.resetZoom" => zoom(None),
        "view.zoomIn" => zoom(Some(0.2)),
        "view.zoomOut" => zoom(Some(-0.2)),
        "view.toggleFullscreen" => {
            if let Some(window) = &window {
                let full = window.is_fullscreen().unwrap_or(false);
                let _ = window.set_fullscreen(!full);
            }
        }
        "edit.undo" => eval("document.execCommand('undo')"),
        "edit.redo" => eval("document.execCommand('redo')"),
        "edit.cut" => eval("document.execCommand('cut')"),
        "edit.copy" => eval("document.execCommand('copy')"),
        "edit.paste" => eval("document.execCommand('paste')"),
        "edit.delete" => eval("document.execCommand('delete')"),
        "edit.selectAll" => eval("document.execCommand('selectAll')"),
        _ => {}
    }
}

fn role_item(app: &AppHandle, role: &str, label: Option<String>) -> tauri::Result<Option<Box<dyn tauri::menu::IsMenuItem<Wry>>>> {
    let label = label.as_deref();
    let item: Box<dyn tauri::menu::IsMenuItem<Wry>> = match role {
        "about" => Box::new(PredefinedMenuItem::about(app, label, None)?),
        "close" => Box::new(PredefinedMenuItem::close_window(app, label)?),
        "copy" => Box::new(PredefinedMenuItem::copy(app, label)?),
        "cut" => Box::new(PredefinedMenuItem::cut(app, label)?),
        "paste" => Box::new(PredefinedMenuItem::paste(app, label)?),
        "undo" => Box::new(PredefinedMenuItem::undo(app, label)?),
        "redo" => Box::new(PredefinedMenuItem::redo(app, label)?),
        "selectAll" => Box::new(PredefinedMenuItem::select_all(app, label)?),
        "hide" => Box::new(PredefinedMenuItem::hide(app, label)?),
        "hideOthers" => Box::new(PredefinedMenuItem::hide_others(app, label)?),
        "unhide" => Box::new(PredefinedMenuItem::show_all(app, label)?),
        "quit" => Box::new(PredefinedMenuItem::quit(app, label)?),
        "togglefullscreen" => Box::new(PredefinedMenuItem::fullscreen(app, label)?),
        "reload" => Box::new(MenuItem::with_id(app, "action:view.reload", label.unwrap_or_default(), true, Some("CmdOrCtrl+R"))?),
        "resetZoom" => Box::new(MenuItem::with_id(app, "action:view.resetZoom", label.unwrap_or_default(), true, Some("CmdOrCtrl+0"))?),
        "zoomIn" => Box::new(MenuItem::with_id(app, "action:view.zoomIn", label.unwrap_or_default(), true, Some("CmdOrCtrl+Plus"))?),
        "zoomOut" => Box::new(MenuItem::with_id(app, "action:view.zoomOut", label.unwrap_or_default(), true, Some("CmdOrCtrl+-"))?),
        "toggleDevTools" => Box::new(MenuItem::with_id(
            app,
            "action:view.toggleDevTools",
            label.unwrap_or_default(),
            true,
            Some("Alt+CmdOrCtrl+I"),
        )?),
        _ => return Ok(None),
    };
    Ok(Some(item))
}

fn window_menu(app: &AppHandle, label: &str) -> tauri::Result<Submenu<Wry>> {
    let menu = Submenu::new(app, label, true)?;
    menu.append(&PredefinedMenuItem::minimize(app, None)?)?;
    menu.append(&PredefinedMenuItem::maximize(app, None)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&PredefinedMenuItem::fullscreen(app, None)?)?;
    menu.append(&PredefinedMenuItem::close_window(app, None)?)?;
    Ok(menu)
}

pub fn create_menu(app: &AppHandle) {
    if !cfg!(target_os = "macos") {
        return;
    }
    if let Err(error) = build_menu(app).and_then(|menu| app.set_menu(menu).map(|_| ())) {
        logging::write("menu", "failed to build menu", json!({ "error": error.to_string() }), Level::Error);
    }
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let groups: Vec<MenuGroup> = serde_json::from_str(MENU_JSON).unwrap_or_default();
    let menu = Menu::new(app)?;
    for group in groups {
        let label = t(&group.label_key);
        if group.role.as_deref() == Some("windowMenu") {
            menu.append(&window_menu(app, &label)?)?;
            continue;
        }
        let submenu = Submenu::new(app, &label, true)?;
        for entry in group.items.unwrap_or_default() {
            if entry.kind == "separator" {
                submenu.append(&PredefinedMenuItem::separator(app)?)?;
                continue;
            }
            let label = entry.label_key.as_deref().map(t);
            if let Some(role) = &entry.role {
                if let Some(item) = role_item(app, role, label)? {
                    submenu.append(item.as_ref())?;
                }
                continue;
            }
            let id = if let Some(command) = &entry.command {
                format!("command:{command}")
            } else if let Some(action) = &entry.action {
                format!("action:{action}")
            } else if let Some(href) = &entry.href {
                format!("href:{href}")
            } else {
                continue;
            };
            let enabled = entry.enabled.as_deref() != Some("updater") || UPDATER_ENABLED;
            let accelerator = entry.accelerator.as_ref().and_then(|map| map.get("macos")).cloned();
            submenu.append(&MenuItem::with_id(app, id, label.unwrap_or_default(), enabled, accelerator.as_deref())?)?;
        }
        menu.append(&submenu)?;
    }
    Ok(menu)
}

pub fn handle_menu_event(app: &AppHandle, id: &str) {
    if let Some(command) = id.strip_prefix("command:") {
        if let Some(window) = windows::last_focused_window(app) {
            let _ = window.emit_to(window.label(), "menu-command", command);
        }
    } else if let Some(action) = id.strip_prefix("action:") {
        run_action(app, windows::focused_window(app), action);
    } else if let Some(href) = id.strip_prefix("href:") {
        windows::open_external_url(href);
    } else if id == "tray:open" {
        windows::show_main_windows(app);
    } else if id == "tray:quit" {
        crate::app::request_quit(app);
    }
}

static TRAY: Mutex<Option<TrayIcon>> = Mutex::new(None);

fn tray_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::new(app)?;
    menu.append(&MenuItem::with_id(app, "tray:open", t("secondBrain.desktop.tray.open"), true, None::<&str>)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "tray:quit", t("secondBrain.desktop.tray.quit"), true, None::<&str>)?)?;
    Ok(menu)
}

pub fn create_tray(app: &AppHandle) {
    if cfg!(target_os = "macos") || TRAY.lock().expect("tray lock").is_some() {
        return;
    }
    let icon = tauri::image::Image::from_path(windows::icon_path(app)).ok();
    let mut builder = TrayIconBuilder::with_id("tenon")
        .tooltip(crate::identity::identity().product_name.clone())
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            let open = matches!(
                event,
                TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. }
                    | TrayIconEvent::DoubleClick { button: MouseButton::Left, .. }
            );
            if open {
                windows::show_main_windows(tray.app_handle());
            }
        });
    if let Some(icon) = icon {
        builder = builder.icon(icon);
    }
    if let Ok(menu) = tray_menu(app) {
        builder = builder.menu(&menu);
    }
    match builder.build(app) {
        Ok(tray) => *TRAY.lock().expect("tray lock") = Some(tray),
        Err(error) => logging::write("tray", "failed to create tray", json!({ "error": error.to_string() }), Level::Warn),
    }
    let handle = app.clone();
    windows::set_hidden_to_background(move || {
        if !cfg!(windows) || !windows::should_tell_background() {
            return;
        }
        use tauri_plugin_notification::NotificationExt;
        let _ = handle
            .notification()
            .builder()
            .title(t("secondBrain.desktop.tray.running"))
            .body(t("secondBrain.desktop.tray.runningDetail"))
            .silent()
            .show();
    });
}

pub fn refresh_tray(app: &AppHandle) {
    if let Some(tray) = TRAY.lock().expect("tray lock").as_ref() {
        if let Ok(menu) = tray_menu(app) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

pub fn destroy_tray() {
    TRAY.lock().expect("tray lock").take();
}

fn widget(app: &AppHandle) -> Option<WebviewWindow> {
    crate::windows::lookup(&app, WIDGET_LABEL)
}

pub fn show_widget(app: &AppHandle) {
    match windows::create_widget_window(app) {
        Ok(window) => {
            let _ = window.show();
            let _ = window.set_focus();
        }
        Err(error) => logging::write("widget", "failed to create widget", json!({ "error": error.to_string() }), Level::Error),
    }
}

pub fn hide_widget(app: &AppHandle) {
    if let Some(window) = widget(app) {
        let _ = window.hide();
    }
}

pub fn toggle_widget(app: &AppHandle) {
    if widget(app).is_some_and(|window| window.is_visible().unwrap_or(false)) {
        return hide_widget(app);
    }
    show_widget(app);
}

pub fn resize_widget(app: &AppHandle, height: f64) {
    if let Some(window) = widget(app) {
        windows::resize_widget(&window, height);
    }
}

pub fn open_in_app(app: &AppHandle, path: &str) {
    if !path.starts_with('/') || path.starts_with("//") {
        return;
    }
    let target = windows::last_focused_window(app)
        .filter(|window| windows::is_main(window.label()))
        .or_else(|| windows::main_windows(app).into_iter().next())
        .or_else(|| windows::create_main_window(app, None).ok());
    let Some(target) = target else { return };
    if target.is_minimized().unwrap_or(false) {
        let _ = target.unminimize();
    }
    let _ = target.show();
    let _ = target.set_focus();
    windows::send_when_loaded(&target, "navigate", json!(path));
}

pub fn register_widget_shortcut(app: &AppHandle) {
    let shortcuts = app.global_shortcut();
    let registered = WIDGET_SHORTCUTS.iter().find(|accelerator| {
        shortcuts
            .on_shortcut(**accelerator, |app, _, event| {
                if event.state() == ShortcutState::Pressed {
                    toggle_widget(app);
                }
            })
            .is_ok()
    });
    match registered {
        Some(accelerator) => {
            logging::write("widget", "global shortcut registered", json!({ "accelerator": accelerator }), Level::Info)
        }
        None => logging::write("widget", "global shortcut unavailable", json!({ "tried": WIDGET_SHORTCUTS }), Level::Warn),
    }
}
