use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str = "flex w-full min-w-0 items-center gap-3 rounded-[8px] px-3 py-2 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none";

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct Row {
    id: String,
    title: String,
    date: String,
}

type State = RwSignal<Vec<Row>, LocalStorage>;

#[wasm_bindgen]
pub struct OverviewRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl OverviewRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        notes: bool,
        rows: JsValue,
        open: Function,
    ) -> Result<OverviewRows, JsError> {
        let rows: Vec<Row> = serde_wasm_bindgen::from_value(rows)?;
        let state = RwSignal::new_local(rows);
        let handle = mount_to(parent, move || list(state, notes, open));
        Ok(OverviewRows {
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

fn list(state: State, notes: bool, open: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|rows| rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| item(state, notes, id, open.clone())
        />
    }
}

fn item(state: State, notes: bool, id: String, open: Function) -> impl IntoView {
    let cell = {
        let id = id.clone();
        move |pick: fn(&Row) -> String| {
            let id = id.clone();
            move || {
                state.with(|rows| {
                    rows.iter()
                        .find(|row| row.id == id)
                        .map(pick)
                        .unwrap_or_default()
                })
            }
        }
    };
    if notes {
        let click = move |_| {
            let _ = open.call1(&JsValue::NULL, &JsValue::from_str(&id));
        };
        return view! {
            <li>
                <button type="button" class=ROW on:click=click>
                    <span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">{cell(|row| row.title.clone())}</span>
                </button>
            </li>
        }
        .into_any();
    }
    view! {
        <li class="grid min-h-10 grid-cols-[100px_minmax(0,1fr)] items-center gap-3 rounded-[12px] px-3">
            <span class="type-meta tabular-nums text-v2-text-text-muted">{cell(|row| row.date.clone())}</span>
            <span class="truncate type-row-title text-v2-text-text-base">{cell(|row| row.title.clone())}</span>
        </li>
    }
    .into_any()
}
