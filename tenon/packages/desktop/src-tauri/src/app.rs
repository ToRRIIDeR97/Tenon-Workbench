use crate::files::{parse_deep_link, DeepLink, DeepLinkKind, DeepLinkQueue, PickedFiles};
use crate::identity::{identity, paths, Channel};
use crate::logging::{self, Level};
use crate::sidecar::{self, SpawnOptions, Supervisor};
use crate::store::{settings, VAULT_FOLDER_KEY};
use crate::translations::{t, tp};
use crate::windows;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::sync::watch;

const QUIT_STOP_TIMEOUT: Duration = Duration::from_secs(8);
const HOSTNAME: &str = "127.0.0.1";

pub type ServerReady = Result<Value, String>;

pub struct State {
    pub ready: watch::Sender<Option<ServerReady>>,
    pub supervisor: tokio::sync::Mutex<Option<Arc<Supervisor>>>,
    pub deep_links: DeepLinkQueue,
    pub picked: PickedFiles,
    pub drafts: Arc<crate::drafts::DraftStore>,
    confirmations: tokio::sync::Mutex<()>,
    quit: Mutex<QuitState>,
}

#[derive(Default, PartialEq)]
enum QuitState {
    #[default]
    Running,
    Stopping,
    Stopped,
}

static STATE: OnceLock<State> = OnceLock::new();
static HANDLE: OnceLock<AppHandle> = OnceLock::new();

pub fn state() -> &'static State {
    STATE.get().expect("app state initialized")
}

pub fn handle() -> &'static AppHandle {
    HANDLE.get().expect("app handle initialized")
}

pub fn apply_legacy_env() {
    let legacy: Vec<(String, String)> = std::env::vars()
        .filter(|(name, _)| name.to_ascii_uppercase().starts_with("OPENCODE_"))
        .collect();
    for (name, value) in legacy {
        let next = format!("TENON_{}", &name["OPENCODE_".len()..]);
        if std::env::var_os(&next).is_none() {
            set_env(&next, &value);
        }
    }
}

pub fn set_env(key: &str, value: &str) {
    unsafe { std::env::set_var(key, value) }
}

pub fn ensure_loopback_no_proxy() {
    for key in ["NO_PROXY", "no_proxy"] {
        let mut items: Vec<String> = std::env::var(key)
            .unwrap_or_default()
            .split(',')
            .map(|item| item.trim().to_string())
            .filter(|item| !item.is_empty())
            .collect();
        for host in ["127.0.0.1", "localhost", "::1"] {
            if !items.iter().any(|item| item.eq_ignore_ascii_case(host)) {
                items.push(host.to_string());
            }
        }
        set_env(key, &items.join(","));
    }
}

pub fn onboarding_test_root() -> Option<PathBuf> {
    if std::env::var("TENON_TEST_ONBOARDING").as_deref() != Ok("1") {
        return None;
    }
    let root = std::env::temp_dir().join(format!("tenon-onboarding-{}", uuid::Uuid::new_v4()));
    for dir in ["data", "config", "cache", "state", "desktop", "session"] {
        let _ = std::fs::create_dir_all(root.join(dir));
    }
    set_env("TENON_DB", ":memory:");
    for (key, dir) in [("XDG_DATA_HOME", "data"), ("XDG_CONFIG_HOME", "config"), ("XDG_CACHE_HOME", "cache"), ("XDG_STATE_HOME", "state")] {
        set_env(key, &root.join(dir).to_string_lossy());
    }
    Some(root)
}

const MIGRATION_MARKER: &str = ".user-data-migrated";
const MIGRATION_SKIP: [&str; 13] = [
    "Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "Crashpad", "logs", "cli",
    "DevToolsActivePort", "SingletonLock", "SingletonCookie", "SingletonSocket", "lockfile",
];

fn copy_tree(from: &Path, to: &Path, top: bool) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let name = entry.file_name();
        if top && MIGRATION_SKIP.contains(&name.to_string_lossy().as_ref()) {
            continue;
        }
        let target = to.join(&name);
        if target.exists() {
            continue;
        }
        let kind = entry.file_type()?;
        if kind.is_dir() {
            copy_tree(&entry.path(), &target, false)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

pub fn migrate_user_data(from: Option<&Path>, to: &Path) -> std::io::Result<&'static str> {
    if to.join(MIGRATION_MARKER).exists() {
        return Ok("done");
    }
    let result = match from.filter(|path| path.exists()) {
        Some(source) => {
            copy_tree(&std::fs::canonicalize(source)?, to, true)?;
            "copied"
        }
        None => "absent",
    };
    std::fs::create_dir_all(to)?;
    let record = json!({ "from": from.map(|path| path.to_string_lossy().to_string()), "result": result });
    std::fs::write(to.join(MIGRATION_MARKER), format!("{record}\n"))?;
    Ok(result)
}

pub fn initialize_old_layout_eligibility(user_data: &Path) -> bool {
    if let Some(Value::Bool(current)) = settings().get(crate::store::OLD_LAYOUT_ELIGIBLE_KEY) {
        return current;
    }
    let eligible = crate::store::has_existing_app_state(user_data);
    settings().set(crate::store::OLD_LAYOUT_ELIGIBLE_KEY, Value::Bool(eligible));
    eligible
}

pub fn init_state(app: &AppHandle) {
    let _ = HANDLE.set(app.clone());
    let drafts = crate::drafts::open(
        &paths().user_data.join("drafts.sqlite"),
        |error| logging::write("drafts", "draft flush failed", json!({ "error": error }), Level::Error),
        |aside| {
            logging::write(
                "drafts",
                "damaged draft store moved aside",
                json!({ "aside": aside.to_string_lossy() }),
                Level::Warn,
            )
        },
    )
    .expect("draft store opens");
    let (ready, _) = watch::channel(None);
    let _ = STATE.set(State {
        ready,
        supervisor: tokio::sync::Mutex::new(None),
        deep_links: DeepLinkQueue::new(),
        picked: PickedFiles::new(),
        drafts,
        confirmations: tokio::sync::Mutex::new(()),
        quit: Mutex::new(QuitState::Running),
    });
}

pub async fn await_initialization() -> ServerReady {
    logging::info("awaiting server ready", Value::Null);
    let mut rx = state().ready.subscribe();
    loop {
        if let Some(result) = rx.borrow().clone() {
            if let Ok(value) = &result {
                logging::info("server ready", json!({ "url": value.get("url") }));
            }
            return result;
        }
        if rx.changed().await.is_err() {
            return Err("server initialization was abandoned".into());
        }
    }
}

pub fn forget_deep_links(label: &str) {
    if let Some(state) = STATE.get() {
        state.deep_links.forget(label);
    }
}

fn emit_deep_links(app: &AppHandle, urls: Vec<String>) {
    let window = windows::last_focused_window(app);
    match &window {
        Some(window) => {
            let label = window.label().to_string();
            let send = |next: Vec<String>| {
                let _ = window.emit_to(window.label(), "deep-link", next);
            };
            state().deep_links.emit(urls, Some((&label, &send)));
        }
        None => state().deep_links.emit(urls, None),
    }
}

fn confirm_deep_link(app: &AppHandle, link: &DeepLink) -> bool {
    let project = link.kind == DeepLinkKind::OpenProject;
    let mut dialog = app
        .dialog()
        .message(tp(
            if project { "secondBrain.desktop.deepLink.openProject.detail" } else { "secondBrain.desktop.deepLink.newSession.detail" },
            &[("path", link.directory.clone())],
        ))
        .title(t(if project { "secondBrain.desktop.deepLink.openProject" } else { "secondBrain.desktop.deepLink.newSession" }))
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            t("secondBrain.desktop.deepLink.open"),
            t("secondBrain.desktop.deepLink.cancel"),
        ));
    if let Some(window) = windows::last_focused_window(app) {
        dialog = dialog.parent(&window);
    }
    dialog.blocking_show()
}

pub fn receive_deep_links(app: &AppHandle, urls: Vec<String>, source: &'static str) {
    let scheme = identity().scheme;
    for value in urls {
        let link = parse_deep_link(&value, &scheme, |directory| Path::new(directory).is_dir());
        logging::info(
            "deep link received",
            json!({ "source": source, "url": crate::platform::redact_url(&value), "accepted": link.is_some() }),
        );
        let Some(link) = link else { continue };
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _turn = state().confirmations.lock().await;
            let confirm_app = app.clone();
            let confirm_link = link.clone();
            let confirmed = tauri::async_runtime::spawn_blocking(move || confirm_deep_link(&confirm_app, &confirm_link))
                .await
                .unwrap_or(false);
            if confirmed {
                emit_deep_links(&app, vec![link.url.clone()]);
            }
        });
    }
}

pub fn deep_links_in(args: &[String]) -> Vec<String> {
    let prefix = format!("{}://", identity().scheme);
    args.iter().filter(|arg| arg.starts_with(&prefix)).cloned().collect()
}

async fn load_shell_env() {
    let user_data = paths().user_data.clone();
    let shell = if cfg!(windows) { None } else { Some(crate::shell_env::user_shell()) };
    let log = |message: String| logging::warn("shell env", json!({ "message": message }));
    let startup = crate::shell_env::load_cached_startup_env(user_data.clone(), shell, log, |fresh| {
        if let Some(env) = &fresh.shell_env {
            for (key, value) in env {
                set_env(key, value);
            }
        }
        if cfg!(windows) && !fresh.registry_paths.is_empty() {
            let path = std::env::var("PATH").unwrap_or_default();
            set_env("PATH", &crate::shell_env::windows_path(&path, &fresh.registry_paths, &|key| std::env::var(key).ok()));
        }
    })
    .await;
    if let Some(env) = &startup.shell_env {
        for (key, value) in env {
            set_env(key, value);
        }
    }
    set_env("TENON_EXPERIMENTAL_ICON_DISCOVERY", "true");
    set_env("TENON_EXPERIMENTAL_FILEWATCHER", "true");
    set_env("TENON_CLIENT", "desktop");
    if std::env::var_os("XDG_STATE_HOME").is_none() {
        set_env("XDG_STATE_HOME", &user_data.to_string_lossy());
    }
    let path = std::env::var("PATH").unwrap_or_default();
    if startup.shell_env.is_none() && !cfg!(windows) {
        set_env("PATH", &crate::shell_env::fallback_path(&path, &paths().home.to_string_lossy()));
    }
    if cfg!(windows) {
        set_env("PATH", &crate::shell_env::windows_path(&path, &startup.registry_paths, &|key| std::env::var(key).ok()));
    }
    let id = identity();
    if std::env::var_os("TENON_DB").is_none() {
        if let Some(database) = crate::identity::stable_database_name(id.channel, id.packaged) {
            set_env("TENON_DB", &database);
        }
    }
    let resources = resource_dir();
    if id.packaged {
        if std::env::var_os("TENON_NATIVE_ADDON").is_none() {
            set_env("TENON_NATIVE_ADDON", &resources.join("native").join("tenon_native.node").to_string_lossy());
        }
    } else if std::env::var_os("TENON_NATIVE_ADDON").is_none() {
        let addon = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../native/tenon_native.node");
        set_env("TENON_NATIVE_ADDON", &addon.to_string_lossy());
    }
    let codetonomy = resources.join("codetonomy");
    let binary = codetonomy.join(if cfg!(windows) { "Codetonomy.exe" } else { "Codetonomy" });
    if binary.exists() && std::env::var_os("TENON_CODETONOMY_BIN").is_none() {
        set_env("TENON_CODETONOMY_BIN", &binary.to_string_lossy());
    }
    if cfg!(windows) && codetonomy.join("sandbox-windows").exists() && std::env::var_os("TENON_CODETONOMY_WORKER_ROOT").is_none() {
        set_env("TENON_CODETONOMY_WORKER_ROOT", &codetonomy.to_string_lossy());
    }
    if std::env::var_os("TENON_CUA_DRIVER_PATH").is_none() && (cfg!(windows) || cfg!(target_os = "macos")) {
        let driver = resources
            .join("cua-driver")
            .join(if cfg!(windows) { "cua-driver.exe" } else { "CuaDriver.app/Contents/MacOS/cua-driver" });
        set_env("TENON_CUA_DRIVER_PATH", &driver.to_string_lossy());
    }
    set_env("TENON_VAULT_DIR", &vault_dir().to_string_lossy());
}

pub fn resource_dir() -> PathBuf {
    if identity().packaged {
        if let Ok(dir) = handle().path().resource_dir() {
            return dir;
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources")
}

pub fn vault_dir() -> PathBuf {
    crate::files::vault_folder(settings().get_string(VAULT_FOLDER_KEY).as_deref(), &paths().documents)
}

pub fn start_server(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        logging::info("sidecar connection started", json!({ "version": "v1" }));
        load_shell_env().await;
        ensure_loopback_no_proxy();
        let result = match launch().await {
            Ok((value, sidecar)) => {
                crate::services::server_ready(&app, &sidecar);
                logging::info("loading task finished", Value::Null);
                Ok(value)
            }
            Err(error) => {
                logging::error("loading task failed", json!({ "error": error }));
                Err(error)
            }
        };
        state().ready.send_replace(Some(result));
    });
}

async fn launch() -> Result<(Value, String), String> {
    let fixed = std::env::var("TENON_PORT").ok().and_then(|value| value.parse::<u16>().ok());
    let password = uuid::Uuid::new_v4().to_string();
    let env = crate::services::bridge_env().await;
    let mut port = match fixed {
        Some(port) => port,
        None => sidecar::free_port(HOSTNAME).map_err(|error| error.to_string())?,
    };
    let mut attempt = 1;
    loop {
        logging::info("spawning sidecar", json!({ "url": format!("http://{HOSTNAME}:{port}") }));
        crate::services::block_browser_origin(&format!("http://{HOSTNAME}:{port}"));
        let options = SpawnOptions {
            hostname: HOSTNAME.into(),
            port,
            password: password.clone(),
            user_data: paths().user_data.clone(),
            env: env.clone(),
        };
        match Supervisor::start(options).await {
            Ok(supervisor) => {
                *state().supervisor.lock().await = Some(supervisor);
                break;
            }
            Err(error) => {
                let raced = fixed.is_none() && attempt < 3 && !sidecar::is_port_free(HOSTNAME, port);
                if !raced {
                    return Err(error);
                }
                port = sidecar::free_port(HOSTNAME).map_err(|error| error.to_string())?;
                logging::info(
                    "sidecar port was taken, retrying",
                    json!({ "url": format!("http://{HOSTNAME}:{port}"), "attempt": attempt }),
                );
                attempt += 1;
            }
        }
    }
    let sidecar = format!("http://{HOSTNAME}:{port}");
    let database = crate::sessions::database(
        std::env::var("TENON_DB").ok().as_deref(),
        std::env::var("XDG_DATA_HOME").ok().as_deref(),
        &paths().home,
    );
    let url = match crate::gateway::start(&format!("{HOSTNAME}:{port}"), &password, database).await {
        Ok(url) => {
            crate::services::block_browser_origin(&url);
            logging::info("gateway listening", json!({ "url": url }));
            url
        }
        Err(error) => {
            logging::warn("gateway unavailable, using the sidecar directly", json!({ "error": error.to_string() }));
            sidecar.clone()
        }
    };
    Ok((json!({ "url": url, "username": "opencode", "password": password }), sidecar))
}

pub async fn kill_sidecar() {
    let current = state().supervisor.lock().await.take();
    if let Some(supervisor) = current {
        supervisor.stop().await;
    }
}

pub async fn stop_sidecars() {
    kill_sidecar().await;
    crate::services::stop_all().await;
}

fn flush_stores() {
    if let Some(state) = STATE.get() {
        state.drafts.flush();
    }
    crate::store::renderer_store().flush();
}

pub fn request_quit(app: &AppHandle) {
    if !windows::confirm_quit(app) {
        windows::set_quitting(false);
        return;
    }
    windows::set_quitting(true);
    begin_exit(app, None);
}

fn begin_exit(app: &AppHandle, relaunch: Option<()>) {
    {
        let mut quit = state().quit.lock().expect("quit lock");
        if *quit == QuitState::Stopping {
            return;
        }
        *quit = QuitState::Stopping;
    }
    flush_stores();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if tokio::time::timeout(QUIT_STOP_TIMEOUT, stop_sidecars()).await.is_err() {
            logging::error("failed to stop sidecars before quit", json!({ "error": "timeout" }));
        }
        *state().quit.lock().expect("quit lock") = QuitState::Stopped;
        ui_teardown();
        if relaunch.is_some() {
            app.restart();
        }
        app.exit(0);
    });
}

fn ui_teardown() {
    crate::ui::destroy_tray();
    crate::services::shutdown();
}

pub fn on_exit_requested(app: &AppHandle, code: Option<i32>, api: &tauri::ExitRequestApi) {
    if *state().quit.lock().expect("quit lock") == QuitState::Stopped {
        return;
    }
    if code.is_none() && cfg!(target_os = "macos") {
        api.prevent_exit();
        return;
    }
    api.prevent_exit();
    if *state().quit.lock().expect("quit lock") == QuitState::Stopping {
        return;
    }
    windows::set_quitting(true);
    windows::skip_unload_prompts();
    begin_exit(app, None);
}

pub fn relaunch(app: &AppHandle) {
    if !windows::confirm_quit(app) {
        return;
    }
    windows::set_quitting(true);
    begin_exit(app, Some(()));
}

pub fn show_updater(_app: &AppHandle) {}

pub fn finish_onboarding(create_default_project: bool) -> Result<Option<String>, String> {
    if !onboarding_pending() {
        logging::write("onboarding", "first launch onboarding already completed", Value::Null, Level::Info);
        return Ok(None);
    }
    let project = create_default_project.then(|| paths().documents.join("Default Project"));
    if let Some(dir) = &project {
        std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    }
    settings().set(crate::store::FIRST_LAUNCH_ONBOARDING_COMPLETE_KEY, Value::Bool(true));
    let shown = project.as_ref().map(|dir| dir.to_string_lossy().to_string());
    logging::write(
        "onboarding",
        "first launch onboarding completed",
        json!({ "createDefaultProject": create_default_project, "defaultProject": shown }),
        Level::Info,
    );
    Ok(shown)
}

pub fn onboarding_pending() -> bool {
    let pending = settings().get(crate::store::FIRST_LAUNCH_ONBOARDING_COMPLETE_KEY) != Some(Value::Bool(true));
    logging::write("onboarding", "first launch onboarding pending checked", json!({ "pending": pending }), Level::Info);
    pending
}

pub fn legacy_dev_source(channel: Channel) -> Option<PathBuf> {
    (identity().packaged && channel == Channel::Dev).then(|| paths().app_data.join(crate::identity::LEGACY_DEV_APP_ID))
}

#[cfg(unix)]
pub fn watch_signals(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        use tokio::signal::unix::{signal, SignalKind};
        let (Ok(mut int), Ok(mut term)) = (signal(SignalKind::interrupt()), signal(SignalKind::terminate())) else { return };
        tokio::select! {
            _ = int.recv() => {}
            _ = term.recv() => {}
        }
        windows::skip_unload_prompts();
        windows::set_quitting(true);
        begin_exit(&app, None);
    });
}

#[cfg(not(unix))]
pub fn watch_signals(_app: AppHandle) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_user_data_once_and_skips_caches() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("old");
        let to = dir.path().join("new");
        std::fs::create_dir_all(from.join("Cache")).unwrap();
        std::fs::write(from.join("tenon.settings.dat"), "{}").unwrap();
        std::fs::write(from.join("Cache").join("x"), "x").unwrap();
        assert_eq!(migrate_user_data(Some(&from), &to).unwrap(), "copied");
        assert!(to.join("tenon.settings.dat").exists());
        assert!(!to.join("Cache").exists());
        assert_eq!(migrate_user_data(Some(&from), &to).unwrap(), "done");
    }

    #[test]
    fn marks_absent_sources() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(migrate_user_data(None, &dir.path().join("new")).unwrap(), "absent");
    }
}
