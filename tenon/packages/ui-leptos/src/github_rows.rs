use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str = "flex min-h-12 min-w-0 flex-1 items-center gap-3 px-4 py-1.5 text-left outline-none hover:bg-v2-overlay-simple-overlay-hover focus-visible:shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)]";
const BOX: &str = "flex size-4 shrink-0 items-center justify-center rounded-[5px] shadow-[inset_0_0_0_1.5px_var(--v2-border-border-base)]";
const BOX_DONE: &str = "bg-v2-background-bg-accent text-v2-text-text-on-accent !shadow-none";
const TITLE: &str = "truncate text-[13px] text-v2-text-text-base";
const TITLE_DONE: &str = "line-through text-v2-text-text-muted";
const ISSUE: &str = "shrink-0 rounded-full bg-v2-background-bg-layer-02 px-2 text-[11px] leading-5 text-v2-text-text-muted";
const BADGE: &str = "shrink-0 rounded-full px-2 text-[11px] leading-5";
const WARN: &str = "bg-v2-state-bg-warning text-v2-state-fg-warning";
const MUTED: &str = "bg-v2-background-bg-layer-02 text-v2-text-text-muted";
const CHECK: &str = r##"<svg data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><use href="#tenon-v2-icon-check"></use></svg>"##;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Thread {
    id: String,
    title: String,
    label: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Row {
    key: String,
    pull: bool,
    number: f64,
    url: String,
    done: bool,
    title: String,
    detail: String,
    badge: String,
    tone: String,
    thread: Option<Thread>,
}

type State = RwSignal<Vec<Row>, LocalStorage>;

#[wasm_bindgen]
pub struct GithubTaskRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl GithubTaskRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        rows: JsValue,
        open: Function,
        thread: Function,
    ) -> Result<GithubTaskRows, JsError> {
        let rows: Vec<Row> = serde_wasm_bindgen::from_value(rows)?;
        let state = RwSignal::new_local(rows);
        let handle = mount_to(parent, move || list(state, open, thread));
        Ok(GithubTaskRows {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, rows: JsValue) -> Result<(), JsError> {
        self.state.set(serde_wasm_bindgen::from_value(rows)?);
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn list(state: State, open: Function, thread: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|rows| rows.iter().map(|row| row.key.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |key| item(state, key, open.clone(), thread.clone())
        />
    }
}

fn item(state: State, key: String, open: Function, thread: Function) -> impl IntoView {
    let row = move || {
        state.with(|rows| {
            rows.iter()
                .find(|row| row.key == key)
                .cloned()
                .unwrap_or_default()
        })
    };
    let row = Memo::new(move |_| row());
    let issue = move || row.with(|row| (!row.pull).then(|| super::number(row.number)));
    let pull = move || row.with(|row| row.pull.then(|| super::number(row.number)));
    let done = move || row.with(|row| row.done);
    let click = move |_| {
        let url = row.with_untracked(|row| row.url.clone());
        let _ = open.call1(&JsValue::NULL, &JsValue::from_str(&url));
    };
    let badge = move || {
        row.with(|row| {
            if row.badge.is_empty() {
                return None;
            }
            let class = match row.tone.as_str() {
                "issue" => ISSUE.to_string(),
                "warn" => format!("{BADGE} {WARN}"),
                _ => format!("{BADGE} {MUTED}"),
            };
            let text = row.badge.clone();
            Some(view! { <span class=class>{text}</span> })
        })
    };
    let link = Memo::new(move |_| row.with(|row| row.thread.clone()));
    let side = move || {
        link.get().map(|link| {
            let thread = thread.clone();
            let id = link.id.clone();
            let click = move |_| {
                let _ = thread.call1(&JsValue::NULL, &JsValue::from_str(&id));
            };
            view! {
                <button
                    type="button"
                    data-action="github-task-thread"
                    title=link.title
                    data-component="button-v2"
                    data-size="small"
                    data-variant="ghost-muted"
                    class="mr-2 max-w-48 shrink-0"
                    on:click=click
                >
                    <span class="truncate">{link.label}</span>
                </button>
            }
        })
    };
    view! {
        <li class="flex items-center">
            <button type="button" class=ROW data-github-issue=issue data-github-pull=pull on:click=click>
                <span
                    aria-hidden="true"
                    class=move || if done() { format!("{BOX} {BOX_DONE}") } else { BOX.to_string() }
                    inner_html=move || if done() { CHECK } else { "" }
                ></span>
                <span class="flex min-w-0 flex-1 flex-col">
                    <span class=move || if done() { format!("{TITLE} {TITLE_DONE}") } else { TITLE.to_string() }>
                        {move || row.with(|row| row.title.clone())}
                    </span>
                    <span class="truncate type-meta text-v2-text-text-muted">{move || row.with(|row| row.detail.clone())}</span>
                </span>
                {badge}
            </button>
            {side}
        </li>
    }
}
