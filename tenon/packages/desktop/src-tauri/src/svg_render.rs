use base64::Engine;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const LABEL: &str = "tenon-svg";
const CHAT_WIDTH: f64 = 760.0;
const CHAT_MAX_HEIGHT: f64 = 640.0;
const PADDING: f64 = 16.0;
const THEME: &str = "--tenon-fg:#f2f2f2;--tenon-muted:#aeaeae;--tenon-accent:#7698fd;--tenon-surface:#2e2e2e;--tenon-border:#ffffff1a";
const STEP_TIMEOUT: Duration = Duration::from_secs(15);
const POLL: Duration = Duration::from_millis(50);

const LAYOUT: &str = r##"(() => {
  const svg = document.querySelector("#stage > svg")
  if (!svg) return undefined
  const box = svg.viewBox && svg.viewBox.baseVal
  const w = box && box.width > 0 ? box.width : parseFloat(svg.getAttribute("width")) || 760
  const h = box && box.height > 0 ? box.height : parseFloat(svg.getAttribute("height")) || 360
  if (!(box && box.width > 0)) svg.setAttribute("viewBox", "0 0 " + w + " " + h)
  let width = Math.min(760, w), height = width * h / w
  if (height > 640) { height = 640; width = height * w / h }
  const stage = document.getElementById("stage")
  stage.style.width = width + "px"
  stage.style.height = height + "px"
  return { width, height }
})()"##;

const INSPECT: &str = r##"(async () => {
  await new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); setTimeout(resolve, 100) })
  const svg = document.querySelector("#stage > svg")
  const frame = svg.getBoundingClientRect()
  const box = svg.viewBox.baseVal
  const scale = frame.width / box.width
  const local = (r) => ({ x: (r.left - frame.left) / scale + box.x, y: (r.top - frame.top) / scale + box.y, w: r.width / scale, h: r.height / scale })
  const round = (n) => Math.round(n)
  const label = (t) => JSON.stringify(t.length > 48 ? t.slice(0, 47) + "…" : t)
  const texts = [...svg.querySelectorAll("text")]
    .map((el) => ({ text: (el.textContent || "").trim().replace(/\s+/g, " "), box: local(el.getBoundingClientRect()), size: parseFloat(getComputedStyle(el).fontSize) || 16 }))
    .filter((t) => t.text && t.box.w > 0 && t.box.h > 0)
  const shapes = [...svg.querySelectorAll("rect, circle, ellipse, polygon")]
    .map((el) => local(el.getBoundingClientRect()))
    .filter((b) => b.w > 8 && b.h > 8 && b.w < box.width * 0.98)
  const area = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
  const issues = []
  for (let i = 0; i < texts.length; i++)
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i], b = texts[j], shared = area(a.box, b.box)
      if (shared > 4 && shared > 0.1 * Math.min(a.box.w * a.box.h, b.box.w * b.box.h))
        issues.push({ kind: "overlap", message: "Labels overlap: " + label(a.text) + " and " + label(b.text) + " near (" + round(Math.max(a.box.x, b.box.x)) + ", " + round(Math.max(a.box.y, b.box.y)) + ")." })
    }
  for (const t of texts) {
    const b = t.box
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2
    const holder = shapes
      .filter((s) => cx > s.x && cx < s.x + s.w && cy > s.y && cy < s.y + s.h)
      .sort((p, q) => p.w * p.h - q.w * q.h)[0]
    if (holder && (b.x < holder.x - 2 || b.x + b.w > holder.x + holder.w + 2))
      issues.push({ kind: "overflow", message: "Text runs past its box: " + label(t.text) + " spans x " + round(b.x) + "–" + round(b.x + b.w) + " but the box spans x " + round(holder.x) + "–" + round(holder.x + holder.w) + "." })
    if (b.x < box.x - 1 || b.y < box.y - 1 || b.x + b.w > box.x + box.width + 1 || b.y + b.h > box.y + box.height + 1)
      issues.push({ kind: "clipped", message: "Cut off by the viewBox: " + label(t.text) + " spans x " + round(b.x) + "–" + round(b.x + b.w) + ", y " + round(b.y) + "–" + round(b.y + b.h) + " outside 0 0 " + round(box.width) + " " + round(box.height) + "." })
    if (t.size * scale < 9)
      issues.push({ kind: "small", message: "Too small to read: " + label(t.text) + " renders at " + (t.size * scale).toFixed(1) + "px; use a larger font or a narrower viewBox." })
  }
  return { width: round(frame.width), height: round(frame.height), issues: issues.slice(0, 30), total: issues.length }
})()"##;

const RASTER: &str = r##"(() => {
  const svg = document.querySelector("#stage > svg")
  const stage = document.getElementById("stage")
  const width = parseFloat(stage.style.width), height = parseFloat(stage.style.height)
  const outerWidth = Math.ceil(width) + 2 * __PADDING__, outerHeight = Math.ceil(height) + 2 * __PADDING__
  const ns = "http://www.w3.org/2000/svg"
  const outer = document.createElementNS(ns, "svg")
  outer.setAttribute("xmlns", ns)
  outer.setAttribute("width", outerWidth)
  outer.setAttribute("height", outerHeight)
  outer.setAttribute("viewBox", "0 0 " + outerWidth + " " + outerHeight)
  outer.setAttribute("font-family", "Inter,\"Segoe UI\",system-ui,sans-serif")
  outer.setAttribute("color", "#f2f2f2")
  const style = document.createElementNS(ns, "style")
  style.textContent = ":root{__THEME__;color-scheme:dark}"
  const background = document.createElementNS(ns, "rect")
  background.setAttribute("width", outerWidth)
  background.setAttribute("height", outerHeight)
  background.setAttribute("fill", "#242424")
  const inner = svg.cloneNode(true)
  inner.setAttribute("x", __PADDING__)
  inner.setAttribute("y", __PADDING__)
  inner.setAttribute("width", width)
  inner.setAttribute("height", height)
  outer.append(style, background, inner)
  const ratio = window.devicePixelRatio || 1
  const canvas = document.createElement("canvas")
  canvas.width = Math.round(outerWidth * ratio)
  canvas.height = Math.round(outerHeight * ratio)
  const image = new Image()
  image.onload = () => {
    try {
      const context = canvas.getContext("2d")
      context.scale(ratio, ratio)
      context.drawImage(image, 0, 0, outerWidth, outerHeight)
      window.__tenonRaster = canvas.toDataURL("image/png")
    } catch {
      window.__tenonRaster = ""
    }
  }
  image.onerror = () => { window.__tenonRaster = "" }
  window.__tenonRaster = undefined
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(outer))
  return null
})()"##;

fn app() -> &'static AppHandle {
    crate::app::handle()
}

fn queue() -> &'static tokio::sync::Mutex<()> {
    static QUEUE: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));
    &QUEUE
}

pub fn document_for(svg: &str) -> String {
    let csp = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
    [
        "<!doctype html><html><head>".to_string(),
        format!("<meta http-equiv=\"Content-Security-Policy\" content=\"{csp}\">"),
        format!("<style>:root{{{THEME};color-scheme:dark}}html,body{{margin:0;background:#242424;color:var(--tenon-fg);"),
        format!("font-family:Inter,\"Segoe UI\",system-ui,sans-serif}}#stage{{position:absolute;left:{PADDING}px;top:{PADDING}px}}"),
        "#stage>svg{display:block;width:100%;height:100%}</style>".to_string(),
        format!("</head><body><div id=\"stage\">{svg}</div></body></html>"),
    ]
    .join("")
}

pub fn report(inspection: &Value) -> String {
    let number = |key: &str| inspection.get(key).and_then(Value::as_f64).unwrap_or(0.0);
    let total = number("total") as u64;
    let issues: Vec<&str> = inspection.get("issues").and_then(Value::as_array).map(|issues| issues.iter().filter_map(|issue| issue.get("message").and_then(Value::as_str)).collect()).unwrap_or_default();
    let size = format!("Rendered at {}×{}px, as the chat shows it.", number("width"), number("height"));
    if total == 0 {
        return format!("{size} No layout problems found.");
    }
    let more = if total > issues.len() as u64 { format!("\n…and {} more.", total - issues.len() as u64) } else { String::new() };
    let mut lines = vec![format!("{size} {total} layout {} to fix before sending:", if total == 1 { "problem" } else { "problems" })];
    lines.extend(issues.iter().map(|message| format!("- {message}")));
    lines.join("\n") + &more
}

fn loads() -> &'static tokio::sync::watch::Sender<u64> {
    static LOADS: LazyLock<tokio::sync::watch::Sender<u64>> = LazyLock::new(|| tokio::sync::watch::channel(0).0);
    &LOADS
}

fn ensure() -> Result<WebviewWindow, String> {
    if let Some(window) = app().get_webview_window(LABEL) {
        return Ok(window);
    }
    WebviewWindowBuilder::new(app(), LABEL, WebviewUrl::External("about:blank".parse().expect("url")))
        .inner_size(CHAT_WIDTH + PADDING * 2.0, CHAT_MAX_HEIGHT + PADDING * 2.0)
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .on_navigation(|url| matches!(url.scheme(), "about" | "data"))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_page_load(|_, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) && payload.url().scheme() == "data" {
                loads().send_modify(|count| *count += 1);
            }
        })
        .build()
        .map_err(|error| error.to_string())
}

async fn open(window: &WebviewWindow, html: &str) -> Result<(), String> {
    let encoded = percent_encoding::utf8_percent_encode(html, crate::browser::COMPONENT);
    let url = format!("data:text/html;charset=utf-8,{encoded}").parse().map_err(|_| "render_timeout".to_string())?;
    let mut changes = loads().subscribe();
    changes.mark_unchanged();
    window.navigate(url).map_err(|error| error.to_string())?;
    tokio::time::timeout(STEP_TIMEOUT, changes.changed()).await.map_err(|_| "render_timeout".to_string())?.map_err(|_| "render_timeout".to_string())
}

async fn eval(window: &WebviewWindow, script: &str) -> Result<Value, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = std::sync::Mutex::new(Some(tx));
    window
        .eval_with_callback(script, move |out| {
            if let Some(tx) = tx.lock().expect("svg lock").take() {
                let _ = tx.send(out);
            }
        })
        .map_err(|error| error.to_string())?;
    let out = tokio::time::timeout(STEP_TIMEOUT, rx).await.map_err(|_| "render_timeout".to_string())?.map_err(|_| "render_timeout".to_string())?;
    Ok(serde_json::from_str(&out).unwrap_or(Value::Null))
}

async fn settle(window: &WebviewWindow, global: &str) -> Result<Value, String> {
    let started = std::time::Instant::now();
    let probe = format!("window.{global} === undefined ? false : {{ value: window.{global} }}");
    while started.elapsed() < STEP_TIMEOUT {
        if let Value::Object(result) = eval(window, &probe).await? {
            return Ok(result.get("value").cloned().unwrap_or(Value::Null));
        }
        tokio::time::sleep(POLL).await;
    }
    Err("render_timeout".into())
}

pub async fn render(svg: &str) -> Result<Value, String> {
    static OPENING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<svg[\s>]").expect("regex"));
    let _turn = queue().lock().await;
    if !OPENING.is_match(svg) {
        return Err("render_svg needs one complete <svg> element.".into());
    }
    let window = ensure()?;
    open(&window, &document_for(svg)).await?;
    let size = eval(&window, LAYOUT).await?;
    if !size.is_object() {
        return Err("The SVG didn't render: check that it is one well-formed <svg> element.".into());
    }
    eval(&window, &format!("window.__tenonInspect = undefined; ({INSPECT}).then((value) => {{ window.__tenonInspect = value }}, () => {{ window.__tenonInspect = null }}); null")).await?;
    let inspection = settle(&window, "__tenonInspect").await?;
    let raster = RASTER.replace("__PADDING__", &PADDING.to_string()).replace("__THEME__", THEME);
    eval(&window, &raster).await?;
    let image = settle(&window, "__tenonRaster").await?;
    let encoded = image.as_str().and_then(|url| url.strip_prefix("data:image/png;base64,")).filter(|data| !data.is_empty()).ok_or("The SVG didn't render: check that it is one well-formed <svg> element.")?;
    let png = base64::engine::general_purpose::STANDARD.decode(encoded).map_err(|error| error.to_string())?;
    Ok(json!({ "text": report(&inspection), "image": base64::engine::general_purpose::STANDARD.encode(png) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_layout_problems() {
        assert_eq!(report(&json!({ "width": 760, "height": 300, "issues": [], "total": 0 })), "Rendered at 760×300px, as the chat shows it. No layout problems found.");
        let one = json!({ "width": 10, "height": 20, "issues": [{ "kind": "small", "message": "Too small." }], "total": 1 });
        assert_eq!(report(&one), "Rendered at 10×20px, as the chat shows it. 1 layout problem to fix before sending:\n- Too small.");
        let more = json!({ "width": 10, "height": 20, "issues": [{ "kind": "small", "message": "A." }], "total": 3 });
        assert_eq!(report(&more), "Rendered at 10×20px, as the chat shows it. 3 layout problems to fix before sending:\n- A.\n…and 2 more.");
    }

    #[test]
    fn wraps_the_svg_in_a_locked_down_page() {
        let page = document_for("<svg viewBox=\"0 0 1 1\"></svg>");
        assert!(page.contains("default-src 'none'"));
        assert!(page.contains("left:16px;top:16px"));
        assert!(page.contains("<div id=\"stage\"><svg"));
    }
}
