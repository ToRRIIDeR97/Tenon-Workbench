#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod browser;
mod capture;
mod computer_indicator;
mod device;
mod dictation;
mod drafts;
mod endpoint;
mod file_viewer;
mod files;
mod gateway;
mod google_calendar;
mod google_domain;
mod harness_sync;
mod identity;
mod imap;
mod ipc;
mod logging;
mod mail;
mod oauth;
mod platform;
mod protocol;
mod remote_access;
mod secrets;
mod services;
mod sessions;
mod shell_env;
mod sidecar;
mod store;
mod svg_render;
mod thread_sync;
mod translations;
mod ui;
mod windows;
mod wsl;

use serde_json::json;
use tauri::RunEvent;

fn main() {
    logging::mark_process_start();
    app::apply_legacy_env();
    let _ = std::env::set_current_dir(dirs::home_dir().unwrap_or_default());
    app::set_env("TENON_DISABLE_EMBEDDED_WEB_UI", "true");
    let test_root = app::onboarding_test_root();
    let paths = identity::init_paths(test_root.as_ref().map(|root| root.join("desktop")));
    let id = identity::identity();

    let migration = if test_root.is_some() {
        Ok("skipped")
    } else {
        app::migrate_user_data(app::legacy_dev_source(id.channel).as_deref(), &paths.user_data)
    };
    let renamed = store::rename_legacy_store_files(&paths.user_data);
    app::initialize_old_layout_eligibility(&paths.user_data);
    logging::init();
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        logging::error("uncaught panic", json!({ "message": info.to_string() }));
        default_hook(info);
    }));
    match renamed {
        Err(error) => logging::error("store file rename failed", json!({ "error": error.to_string() })),
        Ok(list) if !list.is_empty() => logging::info("renamed pre-rename store files", json!({ "count": list.len() })),
        Ok(_) => {}
    }
    match migration {
        Err(error) => logging::error(
            "user data migration failed; retrying on next start",
            json!({ "error": error.to_string() }),
        ),
        Ok(result) => logging::info("user data migration", json!({ "result": result })),
    }
    logging::info(
        "app starting",
        json!({
            "version": identity::version(),
            "packaged": id.packaged,
            "onboardingTest": test_root.is_some(),
            "sinceProcessStart": logging::since_process_start() as u64,
        }),
    );
    app::ensure_loopback_no_proxy();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|handle, argv, _cwd| {
            let urls = app::deep_links_in(&argv);
            if !urls.is_empty() {
                app::receive_deep_links(handle, urls, "second-instance");
            }
            if let Some(window) = windows::last_focused_window(handle) {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .register_asynchronous_uri_scheme_protocol(protocol::SCHEME, |context, request, responder| {
            if context.webview_label() == browser::LABEL {
                return responder.respond(protocol::refused());
            }
            let handle = context.app_handle().clone();
            std::thread::spawn(move || responder.respond(protocol::handle(&handle, &request)));
        })
        .register_asynchronous_uri_scheme_protocol(file_viewer::SCHEME, |context, request, responder| {
            if context.webview_label() == browser::LABEL {
                return responder.respond(protocol::refused());
            }
            std::thread::spawn(move || responder.respond(file_viewer::handle(&request)));
        })
        .invoke_handler(tauri::generate_handler![ipc::ipc, ipc::ipc_bytes, ipc::ipc_raw, ipc::ipc_has_blob])
        .on_menu_event(|handle, event| ui::handle_menu_event(handle, event.id().as_ref()))
        .setup(|tauri_app| {
            let handle = tauri_app.handle().clone();
            app::init_state(&handle);
            let cleanup = store::cleanup_store_files(&identity::paths().user_data, std::time::SystemTime::now());
            if !cleanup.deleted.is_empty() {
                logging::info(
                    "cleaned scoped store files",
                    json!({ "count": cleanup.deleted.len(), "scanned": cleanup.scanned }),
                );
            }
            register_deep_links(&handle);
            services::start(&handle);
            app::start_server(handle.clone());
            app::watch_signals(handle.clone());
            let restored = windows::restore_main_windows(&handle);
            ui::register_widget_shortcut(&handle);
            if !restored.is_empty() {
                ui::create_menu(&handle);
            }
            ui::create_tray(&handle);
            Ok(())
        });

    let tauri_app = match builder.build(tauri::generate_context!()) {
        Ok(tauri_app) => tauri_app,
        Err(error) => {
            logging::error("app startup failed", json!({ "error": error.to_string() }));
            return;
        }
    };
    tauri_app.run(|handle, event| match event {
        RunEvent::ExitRequested { code, api, .. } => app::on_exit_requested(handle, code, &api),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => windows::show_main_windows(handle),
        RunEvent::Exit => {
            store::renderer_store().flush();
        }
        _ => {}
    });
}

fn register_deep_links(handle: &tauri::AppHandle) {
    use tauri_plugin_deep_link::DeepLinkExt;
    let deep_link = handle.deep_link();
    #[cfg(any(windows, target_os = "linux"))]
    {
        if let Err(error) = deep_link.register(identity::identity().scheme) {
            logging::warn("failed to register deep link scheme", json!({ "error": error.to_string() }));
        }
    }
    if !cfg!(target_os = "macos") {
        let urls = app::deep_links_in(&std::env::args().collect::<Vec<_>>());
        if !urls.is_empty() {
            app::receive_deep_links(handle, urls, "argv");
        }
    }
    #[cfg(target_os = "macos")]
    {
        let listener = handle.clone();
        deep_link.on_open_url(move |event| {
            let urls: Vec<String> = event.urls().into_iter().map(|url| url.to_string()).collect();
            app::receive_deep_links(&listener, urls, "open-url");
        });
    }
}
