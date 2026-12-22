use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str = "flex min-h-11 items-center gap-1.5 rounded-[8px] pr-3 transition-colors duration-short ease-standard motion-reduce:transition-none";
const CHECK: &str = "peer appearance-none rounded-full border-[1.5px] border-v2-border-border-base transition-colors duration-short ease-standard checked:border-transparent checked:bg-v2-background-bg-accent hover:border-v2-icon-icon-accent motion-reduce:transition-none size-5";
const TICK: &str = r##"<use href="#tenon-v2-icon-check"></use>"##;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Item {
    key: String,
    task: bool,
    title: String,
    time: String,
    project: String,
    source: String,
    selected: bool,
    label: String,
    checked: bool,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Day {
    key: String,
    weekday: String,
    day: String,
    today: bool,
    items: Vec<Item>,
}

type State = RwSignal<Vec<Day>, LocalStorage>;

#[wasm_bindgen]
pub struct CalendarAgenda {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl CalendarAgenda {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        days: JsValue,
        open: Function,
        toggle: Function,
    ) -> Result<CalendarAgenda, JsError> {
        let days: Vec<Day> = serde_wasm_bindgen::from_value(days)?;
        let state = RwSignal::new_local(days);
        let handle = mount_to(parent, move || list(state, open, toggle));
        Ok(CalendarAgenda {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, days: JsValue) -> Result<(), JsError> {
        self.state.set(serde_wasm_bindgen::from_value(days)?);
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn call(function: &Function, key: &str) {
    let _ = function.call1(&JsValue::NULL, &JsValue::from_str(key));
}

fn list(state: State, open: Function, toggle: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|days| days.iter().map(|day| day.key.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |key| day(state, key, open.clone(), toggle.clone())
        />
    }
}

fn day(state: State, key: String, open: Function, toggle: Function) -> impl IntoView {
    let value = Memo::new(move |_| {
        state.with(|days| days.iter().find(|day| day.key == key).cloned().unwrap_or_default())
    });
    let today = move || value.with(|day| day.today);
    view! {
        <section class="flex gap-2 py-2 shadow-[inset_0_1px_0_var(--v2-border-border-muted)] first:shadow-none [content-visibility:auto] [contain-intrinsic-size:auto_96px]">
            <div class="flex w-16 shrink-0 flex-col items-center pt-1.5">
                <span class="type-caption text-v2-text-text-muted">{move || value.with(|day| day.weekday.clone())}</span>
                <span class=move || {
                    if today() {
                        "mt-1 flex size-8 items-center justify-center rounded-full text-[15px] bg-v2-background-bg-accent text-v2-text-text-contrast [font-weight:600]"
                    } else {
                        "mt-1 flex size-8 items-center justify-center rounded-full text-[15px] text-v2-text-text-base [font-weight:500]"
                    }
                }>
                    {move || value.with(|day| day.day.clone())}
                </span>
            </div>
            <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                <For
                    each=move || value.with(|day| day.items.iter().map(|item| (item.key.clone(), item.task)).collect::<Vec<_>>())
                    key=Clone::clone
                    children=move |(key, task)| item(value, key, task, open.clone(), toggle.clone())
                />
            </div>
        </section>
    }
}

fn item(day: Memo<Day>, key: String, task: bool, open: Function, toggle: Function) -> impl IntoView {
    let lookup = key.clone();
    let row = Memo::new(move |_| {
        day.with(|day| {
            day.items
                .iter()
                .find(|item| item.key == lookup)
                .cloned()
                .unwrap_or_default()
        })
    });
    let selected = move || row.with(|item| item.selected);
    let mark = if task {
        let key = key.clone();
        view! {
            <span class="relative flex shrink-0 items-center justify-center size-5">
                <input
                    type="checkbox"
                    aria-label=move || row.with(|item| item.label.clone())
                    class=CHECK
                    prop:checked=move || row.with(|item| item.checked)
                    on:change=move |_| call(&toggle, &key)
                />
                <svg class="pointer-events-none absolute scale-50 text-v2-text-text-contrast opacity-0 transition-[opacity,translate,scale] peer-checked:scale-100 peer-checked:opacity-100 motion-reduce:transition-none" data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" inner_html=TICK></svg>
            </span>
        }
        .into_any()
    } else {
        view! { <span class="h-7 w-1 rounded-full bg-v2-icon-icon-accent"></span> }.into_any()
    };
    let project = move || {
        row.with(|item| {
            (!item.project.is_empty()).then(|| {
                let text = item.project.clone();
                view! { <span class="block truncate type-meta text-v2-text-text-muted">{text}</span> }
            })
        })
    };
    view! {
        <div class=move || format!("{ROW} {}", if selected() { "bg-v2-overlay-simple-overlay-pressed" } else { "hover:bg-v2-overlay-simple-overlay-hover" })>
            <span class="flex w-9 shrink-0 justify-center">{mark}</span>
            <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-3.5 rounded-[8px] py-2 text-left focus-visible:outline-offset-[-2px]"
                aria-pressed=move || if selected() { "true" } else { "false" }
                on:click=move |_| call(&open, &key)
            >
                <span class="w-28 shrink-0 type-meta tabular-nums text-v2-text-text-muted">{move || row.with(|item| item.time.clone())}</span>
                <span class="min-w-0 flex-1">
                    <span class=move || format!("block truncate text-[13px] text-v2-text-text-base {}", if selected() { "[font-weight:600]" } else { "[font-weight:450]" })>
                        {move || row.with(|item| item.title.clone())}
                    </span>
                    {project}
                </span>
                <span class="shrink-0 type-meta text-v2-text-text-muted">{move || row.with(|item| item.source.clone())}</span>
            </button>
        </div>
    }
}
