use crate::translations::{t, tp};
use serde_json::{json, Map, Value};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const INDICATOR: &str = "tenon-indicator";
const GLOW: &str = "tenon-glow";
const QUIET: Duration = Duration::from_millis(5_000);
const MORPH: Duration = Duration::from_millis(450);
const ANSWER_KEEP: Duration = Duration::from_millis(60_000);
const WATCH_TIMEOUT: Duration = Duration::from_millis(60_000);
const MARGIN: f64 = 20.0;
const PILL: (f64, f64) = (320.0, 44.0);
const CARD: (f64, f64) = (480.0, 230.0);
pub const GLOW_COLOR: &str = "#3b5cf6";

#[derive(Clone, Debug, PartialEq)]
struct Ask {
    id: String,
    action: String,
}

#[derive(Default)]
struct State {
    held: bool,
    ready: bool,
    pending: Option<String>,
    area: Option<(PhysicalPosition<i32>, PhysicalSize<u32>, f64)>,
    timer: u64,
    shrink: u64,
    harness: String,
    dark: bool,
    ask: Option<Ask>,
}

fn state() -> std::sync::MutexGuard<'static, State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(Default::default).lock().expect("indicator lock")
}

#[derive(Default)]
struct Watchers {
    waiting: Vec<tokio::sync::oneshot::Sender<Value>>,
    queued: Vec<(Value, Instant)>,
}

fn watchers() -> std::sync::MutexGuard<'static, Watchers> {
    static WATCHERS: OnceLock<Mutex<Watchers>> = OnceLock::new();
    WATCHERS.get_or_init(Default::default).lock().expect("watch lock")
}

fn notify(notice: Value, keep: bool) {
    let mut watchers = watchers();
    let mut delivered = false;
    for waiting in std::mem::take(&mut watchers.waiting) {
        delivered |= waiting.send(notice.clone()).is_ok();
    }
    if !delivered && keep {
        watchers.queued.push((notice, Instant::now()));
    }
}

pub fn notify_stop() {
    watchers().queued.clear();
    notify(json!({ "stop": true }), false);
}

pub fn notify_answer(id: &str, choice: &str) {
    notify(json!({ "answer": { "id": id, "choice": choice } }), true);
}

fn watch_text(notice: Value) -> Value {
    let mut body = Map::new();
    body.insert("stop".into(), Value::Bool(false));
    if let Value::Object(fields) = notice {
        body.extend(fields);
    }
    json!({ "text": Value::Object(body).to_string() })
}

pub async fn watch() -> Value {
    let waiting = {
        let mut watchers = watchers();
        let mut fresh: Vec<(Value, Instant)> = std::mem::take(&mut watchers.queued).into_iter().filter(|(_, at)| at.elapsed() <= ANSWER_KEEP).collect();
        if !fresh.is_empty() {
            let (notice, _) = fresh.remove(0);
            watchers.queued = fresh;
            return watch_text(notice);
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        watchers.waiting.push(tx);
        rx
    };
    match tokio::time::timeout(WATCH_TIMEOUT, waiting).await {
        Ok(Ok(notice)) => watch_text(notice),
        _ => watch_text(json!({})),
    }
}

pub fn parse_choice(title: &str) -> Option<&str> {
    match title.strip_prefix("answer:") {
        Some(choice @ ("thread" | "once" | "deny")) => Some(choice),
        _ => None,
    }
}

pub fn pill_script(state: &Value) -> String {
    format!("window.tenonPill({state})")
}

const INDICATOR_PAGE: &str = r##"<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><style>
:root{--bg:#ffffff;--fg:#161616;--muted:#5f5f66;--well:#f2f2f3;--line:rgb(0 0 0/.16);--blue:#3b5cf6;--wait:#b26b00;--in:cubic-bezier(.05,.7,.1,1)}
:root[data-dark="1"]{--bg:#2e2e2e;--fg:#f2f2f2;--muted:#a8a8ad;--well:#3a3a3a;--line:rgb(255 255 255/.2);--wait:#f0b34a}
html,body{margin:0;height:100%;background:transparent;font:13px/1.4 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden;color:var(--fg)}
body{display:flex;align-items:flex-end;justify-content:center;padding-bottom:2px;box-sizing:border-box}
.pill{display:flex;flex-direction:column;width:316px;max-width:calc(100% - 4px);border-radius:9999px;background:var(--bg);box-shadow:0 0 0 1px rgb(128 128 128/.3);overflow:hidden;transition:width .45s var(--in),border-radius .45s var(--in)}
.row{display:flex;align-items:center;gap:8px;height:40px;padding:0 4px 0 14px;-webkit-app-region:drag;white-space:nowrap}
.row span{flex:1;overflow:hidden;text-overflow:ellipsis}
.dot{width:8px;height:8px;border-radius:50%;background:var(--blue);flex:none;animation:b 2s ease-in-out infinite}
@keyframes b{50%{transform:scale(1.2);opacity:.6}}
button{-webkit-app-region:no-drag;border:0;border-radius:9999px;height:32px;padding:0 14px;font:inherit;font-weight:600;cursor:pointer;white-space:nowrap}
button:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
#stop{background:var(--fg);color:var(--bg)}
.ask{display:grid;grid-template-rows:0fr;transition:grid-template-rows .45s var(--in)}
.ask>div{overflow:hidden}
.card{display:flex;flex-direction:column;gap:12px;padding:16px 20px 14px;opacity:0;transition:opacity .2s}
.card h1{margin:0;font-size:14px;line-height:20px;font-weight:560}
.card code{display:block;border-radius:16px;background:var(--well);padding:8px 12px;font:12px/20px ui-monospace,"Cascadia Mono",Menlo,monospace;word-break:break-all}
.card p{margin:0;font-size:12px;line-height:16px;color:var(--muted)}
.acts{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.outline{background:transparent;color:var(--fg);box-shadow:inset 0 0 0 1px var(--line);font-weight:500}
.contrast{background:var(--blue);color:#fff;font-weight:500}
body.asking .pill{width:460px;border-radius:24px}
body.asking .row{display:none}
body.asking .ask{grid-template-rows:1fr}
body.asking .card{opacity:1;transition-delay:.1s}
@media (prefers-reduced-motion:reduce){.dot{animation:none}*{transition-duration:0s!important;transition-delay:0s!important}}
</style></head><body><div class="pill">
<div class="row"><i class="dot"></i><span id="label"></span><button id="stop" data-send="stop"></button></div>
<div class="ask"><div><div class="card" role="dialog" aria-labelledby="title"><h1 id="title"></h1><code id="action"></code><p id="note"></p>
<div class="acts"><button class="outline" id="deny" data-send="answer:deny"></button><button class="outline" id="once" data-send="answer:once"></button><button class="contrast" id="thread" data-send="answer:thread"></button></div></div></div></div>
</div><script>
const byId = (id) => document.getElementById(id)
const send = (value) => { document.title = value; setTimeout(() => { document.title = "" }, 50) }
window.tenonPill = (state) => {
  document.documentElement.dataset.dark = state.dark ? "1" : ""
  byId("label").textContent = state.label
  byId("stop").textContent = state.stop
  const ask = state.ask
  if (ask) for (const key of ["title", "action", "note", "deny", "once", "thread"]) byId(key).textContent = ask[key]
  document.body.classList.toggle("asking", !!ask)
}
document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-send]")
  if (!button) return
  if (button.dataset.send.startsWith("answer:")) document.body.classList.remove("asking")
  send(button.dataset.send)
})
</script></body></html>"##;

const GLOW_PAGE: &str = r##"<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden}
.glow{position:fixed;inset:0;pointer-events:none;box-shadow:inset 0 0 0 2px __COLOR__cc,inset 0 0 24px 6px __COLOR__99,inset 0 0 64px 12px __COLOR__40;__MOTION__}
@keyframes g{50%{opacity:.6}}
@media (prefers-reduced-motion:reduce){.glow{animation:none}}
</style></head><body><div class="glow"></div></body></html>"##;

pub fn indicator_page() -> &'static str {
    INDICATOR_PAGE
}

pub fn glow_page(color: Option<&str>, hold: bool) -> String {
    let valid = color.filter(|color| color.len() == 7 && color.starts_with('#') && color[1..].chars().all(|c| c.is_ascii_hexdigit()));
    let motion = if hold { "opacity:.55" } else { "animation:g 2.4s ease-in-out infinite" };
    GLOW_PAGE.replace("__COLOR__", valid.unwrap_or(GLOW_COLOR)).replace("__MOTION__", motion)
}

fn data_url(html: &str) -> WebviewUrl {
    let encoded = percent_encoding::utf8_percent_encode(html, crate::browser::COMPONENT);
    WebviewUrl::External(format!("data:text/html;charset=utf-8,{encoded}").parse().expect("data url"))
}

fn app() -> &'static AppHandle {
    crate::app::handle()
}

fn overlay(label: &str, html: &str, size: (f64, f64)) -> tauri::WebviewWindowBuilder<'static, tauri::Wry, AppHandle> {
    WebviewWindowBuilder::new(app(), label, data_url(html))
        .inner_size(size.0, size.1)
        .decorations(false)
        .transparent(true)
        .resizable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .focusable(false)
        .focused(false)
        .shadow(false)
        .visible(false)
        .on_navigation(|url| url.scheme() == "data")
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
}

fn ensure() -> Option<WebviewWindow> {
    if let Some(window) = app().get_webview_window(INDICATOR) {
        return Some(window);
    }
    state().ready = false;
    overlay(INDICATOR, indicator_page(), PILL)
        .on_document_title_changed(|window, title| on_title(&window, &title))
        .on_page_load(|window, payload| {
            if !matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                return;
            }
            let pending = {
                let mut state = state();
                state.ready = true;
                state.pending.take()
            };
            if let Some(script) = pending {
                let _ = window.eval(script);
            }
        })
        .build()
        .map_err(|error| crate::logging::error("indicator window failed", json!({ "error": error.to_string() })))
        .ok()
}

fn ensure_glow() -> Option<WebviewWindow> {
    if let Some(window) = app().get_webview_window(GLOW) {
        return Some(window);
    }
    let glow = overlay(GLOW, &glow_page(None, false), (800.0, 600.0))
        .build()
        .map_err(|error| crate::logging::error("indicator window failed", json!({ "error": error.to_string() })))
        .ok()?;
    state().held = false;
    Some(glow)
}

fn on_title(window: &WebviewWindow, title: &str) {
    if title == "stop" {
        hide();
        notify_stop();
        return;
    }
    let Some(choice) = parse_choice(title) else { return };
    let Some(ask) = state().ask.take() else { return };
    fold(window);
    notify_answer(&ask.id, choice);
}

fn hold(glow: &WebviewWindow, held: bool) {
    {
        let mut state = state();
        if state.held == held {
            return;
        }
        state.held = held;
    }
    if let WebviewUrl::External(url) = data_url(&glow_page(None, held)) {
        let _ = glow.navigate(url);
    }
}

fn cursor_area() -> Option<(PhysicalPosition<i32>, PhysicalSize<u32>, f64, PhysicalPosition<i32>, PhysicalSize<u32>)> {
    let point = app().cursor_position().ok();
    let monitor = point.and_then(|point| app().monitor_from_point(point.x, point.y).ok().flatten()).or_else(|| app().primary_monitor().ok().flatten())?;
    let area = monitor.work_area();
    Some((area.position, area.size, monitor.scale_factor(), *monitor.position(), *monitor.size()))
}

fn place(window: &WebviewWindow, size: (f64, f64)) {
    let area = state().area.or_else(|| cursor_area().map(|(position, size, scale, _, _)| (position, size, scale)));
    let Some((position, area_size, scale)) = area else { return };
    let width = (size.0 * scale).round();
    let height = (size.1 * scale).round();
    let x = (position.x as f64 + area_size.width as f64 / 2.0 - width / 2.0).round();
    let y = position.y as f64 + area_size.height as f64 - (MARGIN * scale).round() - height;
    let _ = window.set_size(PhysicalSize::new(width as u32, height as u32));
    let _ = window.set_position(PhysicalPosition::new(x as i32, y as i32));
}

fn render(window: &WebviewWindow) {
    let script = {
        let state = state();
        let harness = || vec![("harness", state.harness.clone())];
        let mut pill = json!({
            "dark": state.dark,
            "label": tp("secondBrain.desktop.computer.active", &harness()),
            "stop": t("secondBrain.desktop.computer.stop"),
        });
        if let Some(ask) = &state.ask {
            pill["ask"] = json!({
                "title": tp("secondBrain.desktop.computer.ask.title", &harness()),
                "action": tp("secondBrain.desktop.computer.ask.first", &[("action", ask.action.clone())]),
                "note": t("secondBrain.desktop.computer.ask.note"),
                "deny": t("secondBrain.desktop.computer.ask.deny"),
                "once": t("secondBrain.desktop.computer.ask.once"),
                "thread": t("secondBrain.desktop.computer.ask.thread"),
            });
        }
        pill_script(&pill)
    };
    let ready = {
        let mut state = state();
        if !state.ready {
            state.pending = Some(script.clone());
        }
        state.ready
    };
    if ready {
        let _ = window.eval(script);
    }
}

fn fold(window: &WebviewWindow) {
    render(window);
    if let Some(glow) = app().get_webview_window(GLOW) {
        hold(&glow, false);
    }
    let generation = {
        let mut state = state();
        state.shrink += 1;
        state.shrink
    };
    let window = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(MORPH).await;
        let current = {
            let state = state();
            state.shrink == generation && state.ask.is_none()
        };
        if current {
            place(&window, PILL);
        }
    });
}

fn hide() {
    {
        let mut state = state();
        state.timer += 1;
        state.shrink += 1;
        state.ask = None;
    }
    if let Some(window) = app().get_webview_window(INDICATOR) {
        render(&window);
        let _ = window.hide();
    }
    if let Some(glow) = app().get_webview_window(GLOW) {
        let _ = glow.hide();
    }
}

fn read_ask(value: Option<&Value>) -> Option<Ask> {
    let id = value?.get("id")?.as_str()?;
    let action = value?.get("action")?.as_str()?;
    Some(Ask { id: id.chars().take(120).collect(), action: action.chars().take(120).collect() })
}

fn dark() -> bool {
    crate::windows::main_windows(app()).first().and_then(|window| window.theme().ok()).map(|theme| theme == tauri::Theme::Dark).unwrap_or(false)
}

pub fn indicate(args: &Value) -> Value {
    let reply = json!({ "text": "{}" });
    state().timer += 1;
    if args.get("active") != Some(&Value::Bool(true)) {
        hide();
        return reply;
    }
    let ask = read_ask(args.get("ask"));
    let (Some(window), Some(glow)) = (ensure(), ensure_glow()) else { return reply };
    if !window.is_visible().unwrap_or(false) {
        let found = cursor_area();
        state().area = found.map(|(position, size, scale, _, _)| (position, size, scale));
        if let Some((_, _, _, origin, size)) = found {
            let _ = glow.set_position(origin);
            let _ = glow.set_size(size);
        }
        place(&window, if ask.is_some() { CARD } else { PILL });
    }
    {
        let mut state = state();
        if let Some(harness) = args.get("harness").and_then(Value::as_str).filter(|harness| !harness.is_empty()) {
            state.harness = harness.chars().take(40).collect();
        }
        if state.harness.is_empty() {
            state.harness = "Tenon".into();
        }
        state.dark = dark();
    }
    let had_ask = state().ask.is_some();
    if let Some(ask) = ask.clone() {
        {
            let mut state = state();
            state.ask = Some(ask);
            state.shrink += 1;
        }
        place(&window, CARD);
        hold(&glow, true);
        render(&window);
    } else if had_ask {
        state().ask = None;
        fold(&window);
    }
    if ask.is_none() {
        render(&window);
    }
    let _ = glow.show();
    let _ = glow.set_ignore_cursor_events(true);
    let _ = window.show();
    if args.get("idle") == Some(&Value::Bool(true)) && ask.is_none() {
        let generation = state().timer;
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(QUIET).await;
            if state().timer == generation {
                hide();
            }
        });
    }
    reply
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_no_remote_content_and_sets_words_as_text() {
        let page = indicator_page();
        assert!(page.contains("default-src 'none'"));
        assert!(page.contains("textContent"));
        assert!(!page.contains("innerHTML"));
        for choice in ["deny", "once", "thread"] {
            assert!(page.contains(&format!("data-send=\"answer:{choice}\"")));
        }
        assert!(page.contains("body.asking .pill{width:460px;border-radius:24px}"));
        let script = pill_script(&json!({ "dark": false, "label": "Gemini <b>\"x\"</b>", "stop": "Stop" }));
        assert_eq!(script, r#"window.tenonPill({"dark":false,"label":"Gemini <b>\"x\"</b>","stop":"Stop"})"#);
    }

    #[test]
    fn reads_only_the_three_answers() {
        assert_eq!(parse_choice("answer:thread"), Some("thread"));
        assert_eq!(parse_choice("answer:once"), Some("once"));
        assert_eq!(parse_choice("answer:deny"), Some("deny"));
        assert_eq!(parse_choice("answer:always"), None);
        assert_eq!(parse_choice("stop"), None);
    }

    #[test]
    fn glow_accepts_only_hex_colors() {
        assert!(glow_page(Some("#ff0000"), false).contains("#ff0000cc"));
        assert!(glow_page(Some("red;}"), false).contains(GLOW_COLOR));
        assert!(glow_page(None, true).contains("opacity:.55"));
        assert!(!glow_page(None, true).contains("<script"));
    }

    #[tokio::test]
    async fn watches_deliver_stops_and_answers() {
        let waiting = tokio::spawn(watch());
        tokio::time::sleep(Duration::from_millis(20)).await;
        notify_stop();
        assert_eq!(waiting.await.unwrap(), json!({ "text": "{\"stop\":true}" }));
        let waiting = tokio::spawn(watch());
        tokio::time::sleep(Duration::from_millis(20)).await;
        notify_answer("s1:1", "thread");
        assert_eq!(waiting.await.unwrap(), json!({ "text": "{\"stop\":false,\"answer\":{\"id\":\"s1:1\",\"choice\":\"thread\"}}" }));
        notify_answer("s1:2", "deny");
        assert_eq!(watch().await, json!({ "text": "{\"stop\":false,\"answer\":{\"id\":\"s1:2\",\"choice\":\"deny\"}}" }));
    }
}
