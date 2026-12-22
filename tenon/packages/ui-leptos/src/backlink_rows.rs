use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str = "flex min-h-9 w-full min-w-0 items-center gap-3 rounded-[8px] px-3 py-2 text-left text-[13px] text-v2-text-text-base transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus aria-selected:bg-v2-overlay-simple-overlay-pressed aria-selected:[font-weight:600] motion-reduce:transition-none flex-col !items-start !gap-0.5";

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct Backlink {
    path: String,
    title: String,
    snippet: String,
}

impl Backlink {
    fn key(&self) -> String {
        format!("{}\u{0}{}\u{0}{}", self.path, self.title, self.snippet)
    }
}

#[wasm_bindgen]
pub struct BacklinkRows {
    rows: RwSignal<Vec<Backlink>, LocalStorage>,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl BacklinkRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        rows: JsValue,
        open: Function,
    ) -> Result<BacklinkRows, JsError> {
        let rows = RwSignal::new_local(serde_wasm_bindgen::from_value::<Vec<Backlink>>(rows)?);
        let handle = mount_to(parent, move || list(rows, open));
        Ok(BacklinkRows {
            rows,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, rows: JsValue) -> Result<(), JsError> {
        self.rows.set(serde_wasm_bindgen::from_value(rows)?);
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn list(rows: RwSignal<Vec<Backlink>, LocalStorage>, open: Function) -> impl IntoView {
    view! {
        <For each=move || rows.get() key=Backlink::key children=move |row| item(row, open.clone()) />
    }
}

fn item(row: Backlink, open: Function) -> impl IntoView {
    let Backlink {
        path,
        title,
        snippet,
    } = row;
    let click = move |_| {
        let _ = open.call1(&JsValue::NULL, &JsValue::from_str(&path));
    };
    view! {
        <li>
            <button type="button" class=ROW on:click=click>
                <span class="truncate text-[13px] [font-weight:500]">{title}</span>
                <span class="line-clamp-2 type-meta text-v2-text-text-muted">{snippet}</span>
            </button>
        </li>
    }
}
