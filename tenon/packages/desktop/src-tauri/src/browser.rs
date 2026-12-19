use crate::translations::{t, tp};
use crate::{capture, computer_indicator, device, endpoint, svg_render, thread_sync, windows};
use base64::Engine;
use hyper::StatusCode;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::Duration;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Webview, WebviewUrl, WebviewWindow};
use url::Url;

pub const LABEL: &str = "tenon-browser";
const BODY_LIMIT: usize = 400_000;
const AGENT_SETTLE: Duration = Duration::from_millis(1000);
const LOAD_TIMEOUT: Duration = Duration::from_secs(30);
const EVAL_TIMEOUT: Duration = Duration::from_secs(10);
const PICK_POLL: Duration = Duration::from_millis(150);

type Bounds = (f64, f64, f64, f64);

#[derive(Default)]
struct State {
    webview: Option<Webview>,
    window: Option<String>,
    bounds: Option<Bounds>,
    visible: bool,
    committed: bool,
    loading: bool,
    title: String,
    entries: Vec<String>,
    index: usize,
    stepping: i32,
    native_back: Option<bool>,
    native_forward: Option<bool>,
    blocked: HashSet<String>,
    agent_calls: i64,
    allowed: HashSet<String>,
    asking: HashSet<String>,
    pick: u64,
}

fn state() -> std::sync::MutexGuard<'static, State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(Default::default).lock().expect("browser lock")
}

fn loads() -> &'static tokio::sync::watch::Sender<u64> {
    static LOADS: OnceLock<tokio::sync::watch::Sender<u64>> = OnceLock::new();
    LOADS.get_or_init(|| tokio::sync::watch::channel(0).0)
}

fn bump_loads() {
    loads().send_modify(|count| *count += 1);
}

fn app() -> &'static AppHandle {
    crate::app::handle()
}

pub fn json_text(value: &Value) -> String {
    let mut out = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(b" ");
    let mut serializer = serde_json::Serializer::with_formatter(&mut out, formatter);
    serde::Serialize::serialize(value, &mut serializer).expect("json serializes");
    String::from_utf8(out).expect("json is utf-8")
}

pub fn host_of(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    }
}

pub fn is_local(url: &Url) -> bool {
    static V4: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^127(?:\.\d{1,3}){3}$").expect("regex"));
    static MAPPED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$").expect("regex"));
    let host = url.host_str().unwrap_or_default().trim_end_matches('.').to_lowercase();
    host == "localhost"
        || host == "[::1]"
        || host == "[::]"
        || host == "0.0.0.0"
        || host.ends_with(".localhost")
        || V4.is_match(&host)
        || MAPPED.is_match(&host)
}

fn origin_of(url: &Url) -> String {
    url.origin().ascii_serialization()
}

pub fn is_blocked_request(url: &Url, blocked: &HashSet<String>) -> bool {
    if blocked.contains(&origin_of(url)) {
        return true;
    }
    let port = url.port_or_known_default();
    is_local(url) && blocked.iter().filter_map(|origin| Url::parse(origin).ok()).any(|origin| origin.port_or_known_default() == port)
}

pub fn needs_agent_consent(url: &Url, agent_calls: i64, allowed: &HashSet<String>) -> bool {
    agent_calls > 0 && !is_local(url) && !allowed.contains(&host_of(url))
}

pub const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'!').remove(b'~').remove(b'*').remove(b'\'').remove(b'(').remove(b')');

pub fn normalize_url(input: &str) -> Option<String> {
    static SCHEME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^https?://").expect("regex"));
    static LOCAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(/|$)").expect("regex"));
    static DOMAIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+(:\d+)?(/.*)?$").expect("regex"));
    let value = input.trim();
    if value.is_empty() {
        return None;
    }
    if SCHEME.is_match(value) {
        return Url::parse(value).ok().map(|_| value.to_string());
    }
    if LOCAL.is_match(value) {
        return Some(format!("http://{value}"));
    }
    if DOMAIN.is_match(value) {
        return Some(format!("https://{value}"));
    }
    Some(format!("https://duckduckgo.com/?q={}", utf8_percent_encode(value, COMPONENT)))
}

fn is_web(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

fn is_own_origin(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default().to_lowercase();
    [crate::protocol::SCHEME, crate::file_viewer::SCHEME].iter().any(|scheme| host == format!("{scheme}.localhost"))
}

fn allow_navigation(url: &Url) -> bool {
    if matches!(url.scheme(), "about" | "data" | "blob") {
        return true;
    }
    let permitted = is_web(url) && !is_own_origin(url) && !is_blocked_request(url, &state().blocked);
    let allowed = permitted && !hold_for_consent(url);
    if !allowed {
        bump_loads();
    }
    allowed
}

fn hold_for_consent(url: &Url) -> bool {
    let label = {
        let state = state();
        match &state.window {
            Some(label) if needs_agent_consent(url, state.agent_calls, &state.allowed) => label.clone(),
            _ => return false,
        }
    };
    let host = host_of(url);
    if !state().asking.insert(host.clone()) {
        return true;
    }
    let url = url.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(window) = crate::windows::lookup(&app(), &label) {
            if ask_agent_host(&window, &host).await {
                if let Some(webview) = current() {
                    let _ = webview.navigate(url);
                }
            }
        }
        state().asking.remove(&host);
    });
    true
}

async fn ask_agent_host(window: &WebviewWindow, host: &str) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let dialog = window
        .dialog()
        .message(tp("secondBrain.desktop.browser.agentNavigate.message", &[("host", host.to_string())]))
        .title(t("secondBrain.desktop.browser.agentNavigate.title"))
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            t("secondBrain.desktop.browser.agentNavigate.allow"),
            t("secondBrain.desktop.browser.agentNavigate.deny"),
        ))
        .parent(window);
    let allowed = tauri::async_runtime::spawn_blocking(move || dialog.blocking_show()).await.unwrap_or(false);
    if allowed {
        state().allowed.insert(host.to_string());
    }
    allowed
}

fn current() -> Option<Webview> {
    state().webview.clone()
}

const CONSOLE: &str = r#"(() => {
  if (window.__tenonLog) return
  const log = []
  Object.defineProperty(window, "__tenonLog", { value: log })
  const text = (value) => { if (typeof value === "string") return value; try { return String(value) } catch { return "" } }
  const push = (level, args) => { log.push({ level, text: args.map(text).join(" ") }); if (log.length > 100) log.shift() }
  const levels = { log: "info", info: "info", warn: "warning", error: "error", debug: "debug" }
  for (const [name, level] of Object.entries(levels)) {
    const original = console[name]
    console[name] = function (...args) { try { push(level, args) } catch {} return original.apply(this, args) }
  }
  addEventListener("error", (event) => push("error", [event.message]))
  addEventListener("unhandledrejection", (event) => { const reason = text(event.reason); if (!reason.includes('webview "tenon-browser"')) push("error", ["Uncaught (in promise) " + reason]) })
})()"#;

const NAV_STATE: &str = r#"(() => typeof navigation === "object" && navigation && "canGoBack" in navigation ? [navigation.canGoBack, navigation.canGoForward] : null)()"#;

fn ensure_view(window: &WebviewWindow) -> Result<Webview, String> {
    let existing = {
        let state = state();
        state.webview.clone().zip(state.window.clone())
    };
    if let Some((webview, label)) = existing {
        if label != window.label() {
            webview.reparent(&window.as_ref().window()).map_err(|error| error.to_string())?;
            state().window = Some(window.label().to_string());
        }
        return Ok(webview);
    }
    let blank = Url::parse("about:blank").expect("url");
    let builder = WebviewBuilder::new(LABEL, WebviewUrl::External(blank))
        .initialization_script(CONSOLE)
        .focused(false)
        .on_navigation(allow_navigation)
        .on_new_window(|url, _| {
            if is_web(&url) && !is_own_origin(&url) && !hold_for_consent(&url) {
                if let Some(webview) = current() {
                    let _ = webview.navigate(url);
                }
            }
            NewWindowResponse::Deny
        })
        .on_document_title_changed(|_, title| {
            state().title = title;
            send_state();
        })
        .on_page_load(|_, payload| {
            let finished = matches!(payload.event(), PageLoadEvent::Finished);
            {
                let mut state = state();
                state.loading = !finished;
                state.committed = finished;
                if finished {
                    record(&mut state, payload.url().as_str());
                }
            }
            if finished {
                bump_loads();
            }
            send_state();
        });
    #[cfg(not(target_os = "macos"))]
    let builder = builder.data_directory(crate::identity::paths().user_data.join("browser"));
    #[cfg(target_os = "macos")]
    let builder = builder.data_store_identifier(*b"tenon-browser-v1");
    let webview = window
        .as_ref()
        .window()
        .add_child(builder, LogicalPosition::new(0.0, 0.0), LogicalSize::new(0.0, 0.0))
        .map_err(|error| error.to_string())?;
    let _ = webview.hide();
    let mut state = state();
    state.webview = Some(webview.clone());
    state.window = Some(window.label().to_string());
    Ok(webview)
}

fn record(state: &mut State, url: &str) {
    if url == "about:blank" {
        return;
    }
    let step = std::mem::take(&mut state.stepping);
    let target = state.index as i64 + step as i64;
    if step != 0 && target >= 0 && (target as usize) < state.entries.len() && state.entries[target as usize] == url {
        state.index = target as usize;
        return;
    }
    if state.entries.get(state.index).map(String::as_str) == Some(url) {
        return;
    }
    let keep = if state.entries.is_empty() { 0 } else { state.index + 1 };
    state.entries.truncate(keep);
    state.entries.push(url.to_string());
    state.index = state.entries.len() - 1;
}

fn page_url(webview: &Webview) -> String {
    webview.url().map(|url| url.to_string()).ok().filter(|url| url != "about:blank").unwrap_or_default()
}

fn send_state() {
    let Some(webview) = current() else { return };
    let reply = webview.eval_with_callback(NAV_STATE, |out| {
        if let Ok(Value::Array(values)) = serde_json::from_str::<Value>(&out) {
            let mut state = state();
            state.native_back = values.first().and_then(Value::as_bool);
            state.native_forward = values.get(1).and_then(Value::as_bool);
        }
        emit_state();
    });
    if reply.is_err() {
        emit_state();
    }
}

fn emit_state() {
    let Some(webview) = current() else { return };
    let url = page_url(&webview);
    let (label, payload) = {
        let state = state();
        let Some(label) = state.window.clone() else { return };
        let title = if state.title.is_empty() { url.clone() } else { state.title.clone() };
        let back = state.native_back.unwrap_or(state.index > 0 && !state.entries.is_empty());
        let forward = state.native_forward.unwrap_or(state.index + 1 < state.entries.len());
        (label, json!({ "url": url, "title": title, "loading": state.loading, "canGoBack": back, "canGoForward": forward, "committed": state.committed }))
    };
    crate::ipc::emit_label(app(), &label, "browser-state", payload);
}

fn read_bounds(value: &Value) -> Option<Bounds> {
    let number = |key: &str| value.get(key).and_then(Value::as_f64);
    let width = number("width").filter(|width| width.is_finite())?;
    Some((number("x").unwrap_or(0.0), number("y").unwrap_or(0.0), width, number("height").unwrap_or(0.0)))
}

pub fn show(window: &WebviewWindow, bounds: &Value) -> Result<Value, String> {
    let webview = ensure_view(window)?;
    let bounds = read_bounds(bounds);
    if let Some((x, y, width, height)) = bounds {
        let zoom = windows::zoom_factor(window.label());
        let scaled = ((x * zoom).round(), (y * zoom).round(), (width * zoom).round().max(0.0), (height * zoom).round().max(0.0));
        state().bounds = Some(scaled);
        let _ = webview.set_bounds(tauri::Rect {
            position: LogicalPosition::new(scaled.0, scaled.1).into(),
            size: LogicalSize::new(scaled.2, scaled.3).into(),
        });
        let _ = webview.show();
    } else {
        let _ = webview.hide();
    }
    state().visible = bounds.is_some();
    send_state();
    Ok(Value::Null)
}

async fn load(webview: &Webview, url: &str) {
    let Ok(url) = Url::parse(url) else { return };
    let mut changes = loads().subscribe();
    changes.mark_unchanged();
    if webview.navigate(url).is_err() {
        return;
    }
    let _ = tokio::time::timeout(LOAD_TIMEOUT, changes.changed()).await;
}

pub async fn navigate(window: &WebviewWindow, input: &str) -> Result<Value, String> {
    let webview = ensure_view(window)?;
    let url = normalize_url(input).ok_or("Enter a web address.")?;
    load(&webview, &url).await;
    send_state();
    Ok(Value::Null)
}

pub fn history(direction: &str) -> Result<Value, String> {
    let Some(webview) = current() else { return Ok(Value::Null) };
    match direction {
        "back" => {
            state().stepping = -1;
            let _ = webview.eval("history.back()");
        }
        "forward" => {
            state().stepping = 1;
            let _ = webview.eval("history.forward()");
        }
        "reload" => {
            let _ = webview.reload();
        }
        _ => {}
    }
    Ok(Value::Null)
}

async fn snapshot_png(webview: &Webview, rect: Option<Bounds>) -> Result<Vec<u8>, String> {
    let png = capture::png(webview).await?;
    let width = state().bounds.map(|bounds| bounds.2).unwrap_or(0.0);
    capture::crop(&png, rect, width)
}

pub async fn capture_data_url(rect: &Value) -> Result<Value, String> {
    let Some(webview) = current() else { return Ok(Value::Null) };
    if !state().visible {
        return Ok(Value::Null);
    }
    let rect = read_bounds(rect);
    Ok(match snapshot_png(&webview, rect).await {
        Ok(png) if !png.is_empty() => json!(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png))),
        _ => Value::Null,
    })
}

async fn eval(webview: &Webview, script: &str) -> Result<Value, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = Mutex::new(Some(tx));
    webview
        .eval_with_callback(script, move |out| {
            if let Some(tx) = tx.lock().expect("eval lock").take() {
                let _ = tx.send(out);
            }
        })
        .map_err(|error| error.to_string())?;
    let out = tokio::time::timeout(EVAL_TIMEOUT, rx).await.map_err(|_| "The page didn't respond.".to_string())?.map_err(|_| "The page didn't respond.".to_string())?;
    Ok(serde_json::from_str(&out).unwrap_or(Value::Null))
}

const PICKER: &str = r##"new Promise((resolve) => {
  const box = document.createElement("div")
  box.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;outline:2px solid #3b5cf6;background:rgba(59,92,246,.08);border-radius:3px"
  document.documentElement.appendChild(box)
  const selector = (el) => {
    if (el.id) return "#" + CSS.escape(el.id)
    const parts = []
    for (let node = el; node && node.nodeType === 1 && parts.length < 5; node = node.parentElement) {
      if (node.id) { parts.unshift("#" + CSS.escape(node.id)); break }
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.tagName === node.tagName) : []
      parts.unshift(node.tagName.toLowerCase() + (same.length > 1 ? ":nth-of-type(" + (same.indexOf(node) + 1) + ")" : ""))
    }
    return parts.join(" > ")
  }
  const move = (e) => { const r = e.target.getBoundingClientRect(); Object.assign(box.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" }) }
  const done = (value) => { removeEventListener("mousemove", move, true); removeEventListener("click", click, true); removeEventListener("keydown", key, true); box.remove(); resolve(value) }
  const click = (e) => {
    e.preventDefault(); e.stopPropagation()
    const el = e.target, r = el.getBoundingClientRect(), cs = getComputedStyle(el)
    done({ selector: selector(el), tag: el.tagName.toLowerCase(), text: (el.innerText || "").trim().slice(0, 200),
      html: el.outerHTML.slice(0, 1500), rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      styles: { color: cs.color, background: cs.backgroundColor, font: cs.fontSize + " " + cs.fontFamily, padding: cs.padding, margin: cs.margin } })
  }
  const key = (e) => { if (e.key === "Escape") done(null) }
  addEventListener("mousemove", move, true); addEventListener("click", click, true); addEventListener("keydown", key, true)
})"##;
const SNAPSHOT: &str = r##"(() => {
  const selector = (el) => {
    if (el.id) return "#" + CSS.escape(el.id)
    const parts = []
    for (let node = el; node && node.nodeType === 1 && parts.length < 5; node = node.parentElement) {
      if (node.id) { parts.unshift("#" + CSS.escape(node.id)); break }
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.tagName === node.tagName) : []
      parts.unshift(node.tagName.toLowerCase() + (same.length > 1 ? ":nth-of-type(" + (same.indexOf(node) + 1) + ")" : ""))
    }
    return parts.join(" > ")
  }
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const elements = [...document.querySelectorAll("a[href],button,input,select,textarea,[role=button],[role=link],[contenteditable=true]")]
    .filter(visible).slice(0, 150)
    .map((el) => ({ selector: selector(el), role: el.getAttribute("role") || el.tagName.toLowerCase(),
      name: (el.getAttribute("aria-label") || el.innerText || el.value || el.placeholder || "").trim().slice(0, 80) }))
  const headings = [...document.querySelectorAll("h1,h2,h3")].filter(visible).slice(0, 40)
    .map((el) => ({ level: el.tagName.toLowerCase(), selector: selector(el), text: el.innerText.trim().slice(0, 120) }))
  return { url: location.href, title: document.title, headings, elements, text: (document.body?.innerText || "").slice(0, 8000) }
})()"##;

pub async fn pick() -> Result<Value, String> {
    let Some(webview) = current() else { return Ok(Value::Null) };
    let _ = webview.set_focus();
    let id = {
        let mut state = state();
        state.pick += 1;
        state.pick
    };
    let tag = serde_json::to_string(&format!("{}-{id}", std::process::id())).expect("json");
    let start = format!("window.__tenonPickId = {tag}; window.__tenonPick = undefined; ({PICKER}).then((value) => {{ if (window.__tenonPickId === {tag}) window.__tenonPick = {{ value }} }}, () => {{ window.__tenonPick = {{ value: null }} }}); null");
    eval(&webview, &start).await?;
    let poll = format!("window.__tenonPickId !== {tag} ? {{ value: null }} : (window.__tenonPick ?? false)");
    loop {
        tokio::time::sleep(PICK_POLL).await;
        if state().pick != id {
            return Ok(Value::Null);
        }
        match eval(&webview, &poll).await {
            Ok(Value::Object(result)) => return Ok(result.get("value").cloned().unwrap_or(Value::Null)),
            Ok(_) => {}
            Err(_) => return Ok(Value::Null),
        }
    }
}

pub fn block_origin(origin: &str) {
    state().blocked.insert(origin.to_string());
}

fn focused_or_main() -> Option<WebviewWindow> {
    windows::focused_window(app()).or_else(|| windows::main_windows(app()).into_iter().next())
}

async fn run_tool(name: &str, args: &Value) -> Result<Value, String> {
    if name == "sync_key" || name == "sync_token" {
        return Ok(thread_sync::bridge(name).await);
    }
    if name.starts_with("device_") {
        return device::tool(name, args, |payload| {
            if let Some(window) = focused_or_main() {
                crate::ipc::emit(&window, "device-agent", payload);
            }
        })
        .await;
    }
    if name == "computer_indicator" {
        return Ok(computer_indicator::indicate(args));
    }
    if name == "computer_watch" {
        return Ok(computer_indicator::watch().await);
    }
    if name == "render_svg" {
        return svg_render::render(args.get("svg").and_then(Value::as_str).unwrap_or_default()).await;
    }
    let window = state()
        .window
        .clone()
        .and_then(|label| crate::windows::lookup(&app(), &label))
        .or_else(focused_or_main)
        .ok_or("Open Tenon Workbench to use its browser.")?;
    let webview = ensure_view(&window)?;
    crate::ipc::emit(&window, "browser-agent", json!({ "tool": name }));
    let text_arg = |key: &str| match args.get(key) {
        Some(Value::String(value)) => value.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    };
    if name == "browser_navigate" {
        let url = normalize_url(&text_arg("url")).ok_or("browser_navigate needs an http(s) URL.")?;
        let parsed = Url::parse(&url).map_err(|_| "browser_navigate needs an http(s) URL.".to_string())?;
        if !is_local(&parsed) && !ask_agent_host(&window, &host_of(&parsed)).await {
            return Err(format!("The user didn't allow opening {}.", host_of(&parsed)));
        }
        load(&webview, &url).await;
        send_state();
        let title = eval(&webview, "document.title").await.ok().and_then(|title| title.as_str().map(str::to_string)).unwrap_or_default();
        let url = page_url(&webview);
        let title = if title.is_empty() { url.clone() } else { title };
        return Ok(json!({ "text": json!({ "url": url, "title": title }).to_string() }));
    }
    if page_url(&webview).is_empty() {
        return Err("No page is open. Call browser_navigate first.".into());
    }
    match name {
        "browser_snapshot" => {
            let encoded = eval(&webview, &format!("JSON.stringify({SNAPSHOT})")).await?;
            let snapshot = encoded.as_str().and_then(|text| serde_json::from_str::<Value>(text).ok()).unwrap_or(Value::Null);
            Ok(json!({ "text": json_text(&snapshot) }))
        }
        "browser_click" | "browser_type" => {
            let selector = serde_json::to_string(&text_arg("selector")).expect("json");
            let text = serde_json::to_string(&text_arg("text")).expect("json");
            let click = name == "browser_click";
            let submit = name == "browser_type" && args.get("submit") == Some(&Value::Bool(true));
            let script = format!(
                r#"(() => {{
  const el = document.querySelector({selector})
  if (!el) return false
  el.scrollIntoView({{ block: "center" }})
  if ({click}) {{ el.click(); return true }}
  el.focus()
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set
  setter ? setter.call(el, {text}) : (el.value = {text})
  el.dispatchEvent(new Event("input", {{ bubbles: true }}))
  el.dispatchEvent(new Event("change", {{ bubbles: true }}))
  if ({submit}) {{
    const init = {{ key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }}
    const proceed = el.dispatchEvent(new KeyboardEvent("keydown", init))
    el.dispatchEvent(new KeyboardEvent("keypress", init))
    el.dispatchEvent(new KeyboardEvent("keyup", init))
    if (proceed && el.form && el.tagName !== "TEXTAREA") el.form.requestSubmit()
  }}
  return true
}})()"#
            );
            if eval(&webview, &script).await? != Value::Bool(true) {
                return Err(format!("No element matches {}.", text_arg("selector")));
            }
            Ok(json!({ "text": "Done." }))
        }
        "browser_screenshot" => {
            let visible = state().visible;
            let png = if visible { snapshot_png(&webview, None).await.unwrap_or_default() } else { Vec::new() };
            if png.is_empty() {
                return Err("The browser is hidden. Ask the user to open the Browser tab.".into());
            }
            Ok(json!({ "image": base64::engine::general_purpose::STANDARD.encode(png) }))
        }
        "browser_console" => {
            let log = eval(&webview, "window.__tenonLog || []").await.unwrap_or(Value::Null);
            let lines = log
                .as_array()
                .map(|entries| {
                    entries
                        .iter()
                        .map(|entry| format!("[{}] {}", entry.get("level").and_then(Value::as_str).unwrap_or("info"), entry.get("text").and_then(Value::as_str).unwrap_or_default()))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default();
            Ok(json!({ "text": if lines.is_empty() { "No messages.".to_string() } else { lines } }))
        }
        _ => Err(format!("Unknown tool: {name}")),
    }
}

pub fn answer(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => match value.get("image").and_then(Value::as_str) {
            Some(image) => {
                let mut body = json!({ "image": image, "mimeType": "image/png" });
                if let Some(text) = value.get("text").filter(|text| !text.is_null()) {
                    body["text"] = text.clone();
                }
                body
            }
            None => match value.get("text").filter(|text| !text.is_null()) {
                Some(text) => json!({ "text": text }),
                None => json!({}),
            },
        },
        Err(error) => json!({ "error": error }),
    }
}

async fn route(path: String, args: Value) -> (StatusCode, Value) {
    let name = path.trim_start_matches('/').to_string();
    if !name.starts_with("browser_") {
        return (StatusCode::OK, answer(run_tool(&name, &args).await));
    }
    state().agent_calls += 1;
    let result = run_tool(&name, &args).await;
    tauri::async_runtime::spawn(async {
        tokio::time::sleep(AGENT_SETTLE).await;
        state().agent_calls -= 1;
    });
    (StatusCode::OK, answer(result))
}

pub async fn start_bridge() -> std::io::Result<endpoint::Endpoint> {
    endpoint::start(BODY_LIMIT, std::sync::Arc::new(|path, args| Box::pin(route(path, args)))).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    #[test]
    fn normalizes_addresses_like_the_address_bar() {
        assert_eq!(normalize_url("  ").as_deref(), None);
        assert_eq!(normalize_url("https://example.com/a").as_deref(), Some("https://example.com/a"));
        assert_eq!(normalize_url("localhost:3000/x").as_deref(), Some("http://localhost:3000/x"));
        assert_eq!(normalize_url("[::1]:8080").as_deref(), Some("http://[::1]:8080"));
        assert_eq!(normalize_url("example.com").as_deref(), Some("https://example.com"));
        assert_eq!(normalize_url("rust lang's (book)").as_deref(), Some("https://duckduckgo.com/?q=rust%20lang's%20(book)"));
        assert_eq!(normalize_url("café").as_deref(), Some("https://duckduckgo.com/?q=caf%C3%A9"));
    }

    #[test]
    fn matches_the_browser_policy() {
        assert!(is_local(&url("http://localhost:3000")));
        assert!(is_local(&url("http://app.localhost")));
        assert!(is_local(&url("http://127.4.5.6")));
        assert!(is_local(&url("http://[::1]:9")));
        assert!(is_local(&url("http://[::ffff:127.0.0.1]")));
        assert!(!is_local(&url("https://example.com")));
        let blocked: HashSet<String> = ["http://127.0.0.1:4096".to_string()].into();
        assert!(is_blocked_request(&url("http://127.0.0.1:4096/api"), &blocked));
        assert!(is_blocked_request(&url("http://localhost:4096/"), &blocked));
        assert!(!is_blocked_request(&url("http://localhost:4097/"), &blocked));
        assert!(!is_blocked_request(&url("https://example.com:4096/"), &blocked));
        let allowed: HashSet<String> = ["example.com".to_string()].into();
        assert!(!needs_agent_consent(&url("https://other.com"), 0, &allowed));
        assert!(needs_agent_consent(&url("https://other.com"), 1, &allowed));
        assert!(!needs_agent_consent(&url("https://example.com/x"), 1, &allowed));
        assert!(!needs_agent_consent(&url("http://localhost:1"), 1, &allowed));
        assert!(needs_agent_consent(&url("https://example.com:8443"), 1, &allowed));
    }

    #[test]
    fn rejects_the_app_origins() {
        assert!(is_own_origin(&url("http://oc.localhost/index.html")));
        assert!(!is_own_origin(&url("http://localhost:3000")));
    }

    #[test]
    fn formats_bridge_answers() {
        assert_eq!(answer(Ok(json!({ "text": "a" }))), json!({ "text": "a" }));
        assert_eq!(answer(Ok(json!({ "image": "b" }))), json!({ "image": "b", "mimeType": "image/png" }));
        assert_eq!(answer(Ok(json!({ "image": "b", "text": "c" }))), json!({ "image": "b", "mimeType": "image/png", "text": "c" }));
        assert_eq!(answer(Err("x".into())), json!({ "error": "x" }));
        assert_eq!(json_text(&json!({ "a": [1], "b": [] })), "{\n \"a\": [\n  1\n ],\n \"b\": []\n}");
    }

    #[test]
    fn tracks_history_for_engines_without_the_navigation_api() {
        let mut state = State::default();
        record(&mut state, "https://a/");
        record(&mut state, "https://b/");
        record(&mut state, "https://c/");
        state.stepping = -1;
        record(&mut state, "https://b/");
        assert_eq!(state.index, 1);
        record(&mut state, "https://d/");
        assert_eq!(state.entries, vec!["https://a/", "https://b/", "https://d/"]);
        record(&mut state, "https://d/");
        assert_eq!(state.entries.len(), 3);
    }
}
