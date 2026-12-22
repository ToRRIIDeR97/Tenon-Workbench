use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str = "flex min-h-9 w-full min-w-0 items-center gap-3 rounded-[8px] px-3 py-2 text-left text-[13px] text-v2-text-text-base transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus aria-selected:bg-v2-overlay-simple-overlay-pressed aria-selected:[font-weight:600] motion-reduce:transition-none";

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Row {
    key: String,
    icon: String,
    title: String,
    note: String,
    detail: String,
}

type State = RwSignal<Vec<Row>, LocalStorage>;

#[wasm_bindgen]
pub struct ReviewRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl ReviewRows {
    #[wasm_bindgen(constructor)]
    pub fn new(parent: HtmlElement, rows: JsValue, open: Function) -> Result<ReviewRows, JsError> {
        let rows: Vec<Row> = serde_wasm_bindgen::from_value(rows)?;
        let state = RwSignal::new_local(rows);
        let handle = mount_to(parent, move || list(state, open));
        Ok(ReviewRows {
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

fn list(state: State, open: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|rows| rows.iter().map(|row| row.key.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |key| item(state, key, open.clone())
        />
    }
}

fn item(state: State, key: String, open: Function) -> impl IntoView {
    let row = {
        let key = key.clone();
        Memo::new(move |_| {
            state.with(|rows| {
                rows.iter()
                    .find(|row| row.key == key)
                    .cloned()
                    .unwrap_or_default()
            })
        })
    };
    let click = move |_| {
        let _ = open.call1(&JsValue::NULL, &JsValue::from_str(&key));
    };
    let href = move || row.with(|row| format!("#tenon-v2-icon-{}", row.icon));
    let note = move || {
        row.with(|row| {
            let text = row.note.clone();
            (!text.is_empty()).then(|| {
                view! {
                    <span class="hidden shrink-0 truncate type-meta text-v2-text-text-muted @min-[560px]:inline">{text}</span>
                }
            })
        })
    };
    let detail = move || {
        row.with(|row| {
            let text = row.detail.clone();
            (!text.is_empty()).then(|| {
                view! { <span class="shrink-0 type-meta tabular-nums text-v2-text-text-muted">{text}</span> }
            })
        })
    };
    view! {
        <li>
            <button type="button" class=ROW on:click=click>
                <svg class="shrink-0 text-v2-icon-icon-muted" data-slot="icon-svg" width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                    <use href=href></use>
                </svg>
                <span class="min-w-0 flex-1 truncate">{move || row.with(|row| row.title.clone())}</span>
                {note}
                {detail}
            </button>
        </li>
    }
}
