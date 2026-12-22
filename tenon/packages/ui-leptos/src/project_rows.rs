use crate::number;
use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str = "flex w-full min-w-0 items-center gap-3 rounded-[8px] px-3 py-2 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none";

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Project {
    id: String,
    name: String,
    progress_percent: f64,
}

type State = RwSignal<Vec<Project>, LocalStorage>;

#[wasm_bindgen]
pub struct ProjectRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl ProjectRows {
    #[wasm_bindgen(constructor)]
    pub fn new(parent: HtmlElement, rows: JsValue, open: Function) -> Result<ProjectRows, JsError> {
        let rows: Vec<Project> = serde_wasm_bindgen::from_value(rows)?;
        let state = RwSignal::new_local(rows);
        let handle = mount_to(parent, move || list(state, open));
        Ok(ProjectRows {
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
            each=move || state.with(|rows| rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| item(state, id, open.clone())
        />
    }
}

fn width(value: f64) -> String {
    let rounded = (value + 0.5).floor();
    let clamped = if rounded.is_nan() {
        rounded
    } else {
        rounded.clamp(2.0, 100.0)
    };
    format!("width: {}%;", number(clamped))
}

fn item(state: State, id: String, open: Function) -> impl IntoView {
    let read = {
        let id = id.clone();
        move |pick: fn(&Project) -> String| {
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
    let click = move |_| {
        let _ = open.call1(&JsValue::NULL, &JsValue::from_str(&id));
    };
    view! {
        <li>
            <button type="button" class=ROW on:click=click>
                <span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">{read(|row| row.name.clone())}</span>
                <span class="h-1.5 min-w-0 overflow-hidden rounded-full bg-v2-background-bg-layer-02 w-16 shrink-0" aria-hidden="true">
                    <span
                        class="block h-full rounded-full bg-v2-icon-icon-accent transition-[width] duration-medium ease-standard motion-reduce:transition-none"
                        style=read(|row| width(row.progress_percent))
                    ></span>
                </span>
                <span class="w-9 shrink-0 text-right type-meta tabular-nums text-v2-text-text-muted">{read(|row| format!("{}%", number(row.progress_percent)))}</span>
            </button>
        </li>
    }
}
