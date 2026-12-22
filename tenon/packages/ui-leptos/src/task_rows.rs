use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str = "flex w-full min-w-0 items-center gap-3 rounded-[8px] px-3 py-2 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none min-h-12 py-1.5 [content-visibility:auto] [contain-intrinsic-size:auto_48px]";
const CHECK: &str = "peer appearance-none rounded-full border-[1.5px] border-v2-border-border-base transition-colors duration-short ease-standard checked:border-transparent checked:bg-v2-background-bg-accent hover:border-v2-icon-icon-accent motion-reduce:transition-none size-5";
const TICK: &str = r##"<use href="#tenon-v2-icon-check"></use>"##;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Row {
    id: String,
    title: String,
    meta: Vec<String>,
    overdue: String,
    source: String,
    selected: bool,
    done: bool,
    label: String,
}

type State = RwSignal<Vec<Row>, LocalStorage>;

#[wasm_bindgen]
pub struct CalendarTaskRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl CalendarTaskRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        rows: JsValue,
        open: Function,
        toggle: Function,
    ) -> Result<CalendarTaskRows, JsError> {
        let rows: Vec<Row> = serde_wasm_bindgen::from_value(rows)?;
        let state = RwSignal::new_local(rows);
        let handle = mount_to(parent, move || list(state, open, toggle));
        Ok(CalendarTaskRows {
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

fn call(function: &Function, id: &str) {
    let _ = function.call1(&JsValue::NULL, &JsValue::from_str(id));
}

fn list(state: State, open: Function, toggle: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|rows| rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| row(state, id, open.clone(), toggle.clone())
        />
    }
}

fn row(state: State, id: String, open: Function, toggle: Function) -> impl IntoView {
    let lookup = id.clone();
    let value = Memo::new(move |_| {
        state.with(|rows| rows.iter().find(|row| row.id == lookup).cloned().unwrap_or_default())
    });
    let selected = move || value.with(|row| row.selected);
    let check = id.clone();
    let overdue = move || {
        value.with(|row| {
            (!row.overdue.is_empty()).then(|| {
                let text = row.overdue.clone();
                view! { <span class="text-v2-text-text-critical">{text}</span> }
            })
        })
    };
    view! {
        <div class=move || if selected() { format!("{ROW} !bg-v2-overlay-simple-overlay-pressed") } else { ROW.to_string() }>
            <span class="relative flex shrink-0 items-center justify-center size-5">
                <input
                    type="checkbox"
                    aria-label=move || value.with(|row| row.label.clone())
                    class=CHECK
                    prop:checked=move || value.with(|row| row.done)
                    on:change=move |_| call(&toggle, &check)
                />
                <svg class="pointer-events-none absolute scale-50 text-v2-text-text-contrast opacity-0 transition-[opacity,translate,scale] peer-checked:scale-100 peer-checked:opacity-100 motion-reduce:transition-none" data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" inner_html=TICK></svg>
            </span>
            <button
                type="button"
                class="min-w-0 flex-1 rounded-[8px] text-left focus-visible:outline-offset-[-2px]"
                aria-pressed=move || if selected() { "true" } else { "false" }
                on:click=move |_| call(&open, &id)
            >
                <span class=move || {
                    let weight = if selected() { " [font-weight:600]" } else { "" };
                    let tone = if value.with(|row| row.done) { "text-v2-text-text-muted line-through" } else { "text-v2-text-text-base" };
                    format!("block truncate type-row-title{weight} {tone}")
                }>
                    {move || value.with(|row| row.title.clone())}
                </span>
                <span class="block truncate type-meta text-v2-text-text-muted">{move || value.with(|row| row.meta.clone())}</span>
            </button>
            <span class="flex shrink-0 flex-col items-end gap-0.5 type-meta text-v2-text-text-muted">
                {overdue}
                <span>{move || value.with(|row| row.source.clone())}</span>
            </span>
        </div>
    }
}
