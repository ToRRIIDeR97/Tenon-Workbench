use crate::{number, Translate};
use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str = "flex w-full min-w-0 items-center gap-3 rounded-[8px] px-3 py-2 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none";
const MUTED: &str = "flex w-full min-w-0 items-center gap-3 rounded-[8px] px-3 py-2 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none type-control text-v2-text-text-muted";

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct Item {
    kind: String,
    id: String,
    title: String,
    start: Option<String>,
    overdue: bool,
    project: Option<String>,
}

impl Item {
    fn key(&self) -> String {
        format!("{}:{}", self.kind, self.id)
    }
}

type State = RwSignal<(Vec<Item>, f64, Translate), LocalStorage>;

#[wasm_bindgen]
pub struct TodayRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl TodayRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        rows: JsValue,
        more: f64,
        translate: Function,
        open: Function,
        toggle: Function,
    ) -> Result<TodayRows, JsError> {
        let rows: Vec<Item> = serde_wasm_bindgen::from_value(rows)?;
        let state = RwSignal::new_local((rows, more, Translate(translate)));
        let handle = mount_to(parent, move || list(state, open, toggle));
        Ok(TodayRows {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, rows: JsValue, more: f64, translate: Function) -> Result<(), JsError> {
        let rows: Vec<Item> = serde_wasm_bindgen::from_value(rows)?;
        self.state.set((rows, more, Translate(translate)));
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn call(function: &Function, kind: &str, id: &str) {
    let _ = function.call2(
        &JsValue::NULL,
        &JsValue::from_str(kind),
        &JsValue::from_str(id),
    );
}

fn list(state: State, open: Function, toggle: Function) -> impl IntoView {
    let calendar = {
        let open = open.clone();
        move |_| call(&open, "", "")
    };
    let fallback = move || {
        state.with(|(rows, _, translate)| {
            rows.is_empty().then(|| {
                let label = translate.text("secondBrain.home.nothingToday", &[]);
                let calendar = calendar.clone();
                view! { <li><button type="button" class=MUTED on:click=calendar>{label}</button></li> }
            })
        })
    };
    let more = {
        let open = open.clone();
        move || {
            state.with(|(_, more, translate)| {
                (*more > 0.0).then(|| {
                    let label = translate.text("secondBrain.home.more", &[("count", &number(*more))]);
                    let open = open.clone();
                    view! { <li><button type="button" class=MUTED on:click=move |_| call(&open, "", "")>{label}</button></li> }
                })
            })
        }
    };
    view! {
        <For
            each=move || state.with(|(rows, _, _)| rows.iter().map(Item::key).collect::<Vec<_>>())
            key=String::clone
            children=move |key| item(state, key, open.clone(), toggle.clone())
        />
        {fallback}
        {more}
    }
}

fn read<T: Default>(state: State, key: &str, pick: impl Fn(&Item, &Translate) -> T) -> T {
    state.with(|(rows, _, translate)| {
        rows.iter()
            .find(|row| row.key() == key)
            .map(|row| pick(row, translate))
            .unwrap_or_default()
    })
}

fn item(state: State, key: String, open: Function, toggle: Function) -> impl IntoView {
    let (kind, id) = state.with_untracked(|(rows, _, _)| {
        rows.iter()
            .find(|row| row.key() == key)
            .map(|row| (row.kind.clone(), row.id.clone()))
            .unwrap_or_default()
    });
    let task = kind == "task";
    let time = {
        let key = key.clone();
        move || {
            read(state, &key, |row, translate| {
                (row.kind == "event").then(|| {
                    let start = row.start.clone().filter(|start| !start.is_empty());
                    start.unwrap_or_else(|| translate.text("secondBrain.home.allDay", &[]))
                })
            })
            .map(|time| view! { <span class="type-meta tabular-nums text-v2-text-text-muted">{time}</span> })
        }
    };
    let title = {
        let key = key.clone();
        move || read(state, &key, |row, _| row.title.clone())
    };
    let overdue = {
        let key = key.clone();
        move || {
            read(state, &key, |row, translate| {
                (row.kind == "task" && row.overdue).then(|| translate.text("secondBrain.tasks.overdue", &[]))
            })
            .map(|label| view! { <span class="shrink-0 type-meta text-v2-state-fg-danger">{label}</span> })
        }
    };
    let project = {
        let key = key.clone();
        move || {
            read(state, &key, |row, _| row.project.clone().filter(|name| !name.is_empty()))
                .map(|name| view! { <span class="max-w-40 shrink-0 truncate type-meta text-v2-text-text-muted">{name}</span> })
        }
    };
    let check = task.then(|| {
        let label = {
            let key = key.clone();
            move || read(state, &key, |row, translate| translate.text("secondBrain.tasks.toggle", &[("title", &row.title)]))
        };
        let id = id.clone();
        view! {
            <span class="absolute inset-y-0 left-3 flex w-12 items-center">
                <span class="relative flex shrink-0 items-center justify-center size-4">
                    <input
                        type="checkbox"
                        aria-label=label
                        class="peer appearance-none rounded-full border-[1.5px] border-v2-border-border-base transition-colors duration-short ease-standard checked:border-transparent checked:bg-v2-background-bg-accent hover:border-v2-icon-icon-accent motion-reduce:transition-none size-4"
                        prop:checked=move || {
                            state.track();
                            false
                        }
                        on:change=move |_| call(&toggle, "task", &id)
                    />
                    <svg class="pointer-events-none absolute scale-50 text-v2-text-text-contrast opacity-0 transition-[opacity,translate,scale] peer-checked:scale-100 peer-checked:opacity-100 motion-reduce:transition-none" data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                        <use href="#tenon-v2-icon-check"></use>
                    </svg>
                </span>
            </span>
        }
    });
    view! {
        <li class="relative">
            <button type="button" class=ROW on:click=move |_| call(&open, &kind, &id)>
                <span class="flex w-12 shrink-0">{time}</span>
                <span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">{title}</span>
                {overdue}
                {project}
            </button>
            {check}
        </li>
    }
}
