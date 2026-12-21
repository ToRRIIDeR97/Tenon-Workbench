use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str = "flex w-full min-w-0 flex-col gap-0.5 rounded-[8px] px-3 py-2 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none";
const SELECTED: &str = "bg-v2-overlay-simple-overlay-pressed [font-weight:600]";

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Run {
    id: String,
    status: String,
    name: String,
    state: String,
    project: String,
}

type State = RwSignal<(Vec<Run>, String), LocalStorage>;

#[wasm_bindgen]
pub struct RunRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl RunRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        runs: JsValue,
        selected: String,
        select: Function,
    ) -> Result<RunRows, JsError> {
        let runs: Vec<Run> = serde_wasm_bindgen::from_value(runs)?;
        let state = RwSignal::new_local((runs, selected));
        let handle = mount_to(parent, move || list(state, select));
        Ok(RunRows {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, runs: JsValue, selected: String) -> Result<(), JsError> {
        let runs: Vec<Run> = serde_wasm_bindgen::from_value(runs)?;
        self.state.set((runs, selected));
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn list(state: State, select: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|(runs, _)| runs.iter().map(|run| run.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| item(state, id, select.clone())
        />
    }
}

fn item(state: State, id: String, select: Function) -> impl IntoView {
    let run = {
        let id = id.clone();
        Memo::new(move |_| {
            state.with(|(runs, _)| {
                runs.iter()
                    .find(|run| run.id == id)
                    .cloned()
                    .unwrap_or_default()
            })
        })
    };
    let current = {
        let id = id.clone();
        Memo::new(move |_| state.with(|(_, selected)| *selected == id))
    };
    let click = {
        let id = id.clone();
        move |_| {
            let _ = select.call1(&JsValue::NULL, &JsValue::from_str(&id));
        }
    };
    view! {
        <li>
            <button
                type="button"
                data-run=id
                data-status=move || run.with(|run| run.status.clone())
                aria-current=move || current.get().then_some("true")
                class=move || if current.get() { format!("{ROW} {SELECTED}") } else { ROW.to_string() }
                on:click=click
            >
                <span class="flex min-w-0 items-center gap-2">
                    <span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">{move || run.with(|run| run.name.clone())}</span>
                    <span class="shrink-0 type-meta text-v2-text-text-muted">{move || run.with(|run| run.state.clone())}</span>
                </span>
                <span class="min-w-0 truncate type-meta text-v2-text-text-muted">{move || run.with(|run| run.project.clone())}</span>
            </button>
        </li>
    }
}
