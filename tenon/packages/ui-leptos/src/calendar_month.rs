use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use leptos::tachys::html::attribute::custom::custom_attribute;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const CELL: &str = "group/day flex min-h-0 flex-col items-stretch overflow-hidden border-b border-r border-v2-border-border-muted p-1 [&:nth-child(7n)]:border-r-0 [&:nth-last-child(-n+7)]:border-b-0";
const DAY: &str = "flex size-7 shrink-0 items-center justify-center rounded-full text-[12px] transition-colors duration-short ease-standard motion-reduce:transition-none";
const NEW: &str = "opacity-0 transition-opacity duration-short ease-standard focus-visible:opacity-100 group-hover/day:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100";
const EVENT: &str = "min-h-6 w-full truncate rounded-[8px] bg-v2-background-bg-accent-container px-2 text-left text-[11px] text-v2-text-text-on-accent-container transition-[filter,border-radius] duration-short ease-standard hover:brightness-95 active:rounded-[4px] focus-visible:outline-offset-[-2px] motion-reduce:transition-none";
const TASK: &str = "min-h-6 w-full truncate rounded-[8px] px-2 text-left text-[11px] text-v2-text-text-muted shadow-[inset_0_0_0_1px_var(--v2-border-border-base)] transition-[background-color,border-radius] duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:rounded-[4px] focus-visible:outline-offset-[-2px] motion-reduce:transition-none";
const MORE: &str = "min-h-6 w-full shrink-0 truncate rounded-[8px] px-2 text-left text-[11px] text-v2-text-text-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:outline-offset-[-2px] motion-reduce:transition-none";
const ICON_PROP: &str = "function () { [native code] }";

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Item {
    kind: String,
    id: String,
    time: Option<String>,
    title: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
struct Day {
    date: String,
    day: String,
    today: bool,
    in_month: bool,
    open: String,
    new: String,
    items: Vec<Item>,
    more: Option<String>,
    more_label: String,
}

type State = RwSignal<Vec<Day>, LocalStorage>;

#[wasm_bindgen]
pub struct CalendarMonth {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl CalendarMonth {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        days: JsValue,
        act: Function,
    ) -> Result<CalendarMonth, JsError> {
        let days: Vec<Day> = serde_wasm_bindgen::from_value(days)?;
        let state = RwSignal::new_local(days);
        let handle = mount_to(parent, move || grid(state, act));
        Ok(CalendarMonth {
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

fn call(act: &Function, action: &str, date: &str, id: &str) {
    let _ = act.call3(
        &JsValue::NULL,
        &JsValue::from_str(action),
        &JsValue::from_str(date),
        &JsValue::from_str(id),
    );
}

fn grid(state: State, act: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|days| days.iter().map(|day| day.date.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |date| cell(state, date, act.clone())
        />
    }
}

fn day_class(day: &Day) -> String {
    let mut class = DAY.to_string();
    if day.today {
        class.push_str(" bg-v2-background-bg-accent text-v2-text-text-contrast [font-weight:600]");
    } else {
        class.push_str(" hover:bg-v2-overlay-simple-overlay-hover");
        class.push_str(if day.in_month {
            " text-v2-text-text-base"
        } else {
            " text-v2-text-text-faint"
        });
    }
    class
}

fn cell(state: State, date: String, act: Function) -> impl IntoView {
    let day = {
        let date = date.clone();
        Memo::new(move |_| {
            state.with(|days| {
                days.iter()
                    .find(|day| day.date == date)
                    .cloned()
                    .unwrap_or_default()
            })
        })
    };
    let open = {
        let act = act.clone();
        let date = date.clone();
        move |_| call(&act, "day", &date, "")
    };
    let add = {
        let act = act.clone();
        let date = date.clone();
        move |_| call(&act, "new", &date, "")
    };
    let more = {
        let act = act.clone();
        let date = date.clone();
        move || {
            day.with(|day| day.more.clone().map(|text| (text, day.more_label.clone()))).map(|(text, label)| {
                let act = act.clone();
                let date = date.clone();
                view! {
                    <button type="button" class=MORE aria-label=label on:click=move |_| call(&act, "day", &date, "")>
                        {text}
                    </button>
                }
            })
        }
    };
    let items = {
        let act = act.clone();
        let date = date.clone();
        view! {
            <For
                each=move || day.with(|day| day.items.iter().map(|item| format!("{}:{}", item.kind, item.id)).collect::<Vec<_>>())
                key=String::clone
                children=move |key| item(day, key, date.clone(), act.clone())
            />
        }
    };
    view! {
        <div class=CELL>
            <div class="relative mb-1 flex shrink-0 justify-center">
                <button
                    type="button"
                    class=move || day.with(day_class)
                    aria-label=move || day.with(|day| day.open.clone())
                    aria-current=move || day.with(|day| day.today.then_some("date"))
                    on:click=open
                >
                    {move || day.with(|day| day.day.clone())}
                </button>
                <div data-component="tooltip-v2-trigger" class="absolute right-0 top-0" prop:tenonTooltip=move || day.with(|day| day.new.clone())>
                    {view! { <button
                        type="button"
                        aria-label=move || day.with(|day| day.new.clone())
                        data-component="icon-button-v2"
                        data-size="small"
                        data-variant="ghost"
                        class=NEW
                        on:click=add
                    >
                        <svg data-slot="icon-svg" width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                            <use href="#tenon-v2-icon-plus"></use>
                        </svg>
                    </button> }.add_any_attr(custom_attribute("icon", ICON_PROP))}
                </div>
            </div>
            <div class=move || if day.with(|day| day.in_month) { "flex min-h-0 flex-col gap-0.5 overflow-hidden" } else { "flex min-h-0 flex-col gap-0.5 overflow-hidden opacity-60" }>
                {items}
                {more}
            </div>
        </div>
    }
}

fn item(day: Memo<Day>, key: String, date: String, act: Function) -> impl IntoView {
    let entry = {
        let key = key.clone();
        Memo::new(move |_| {
            day.with(|day| {
                day.items
                    .iter()
                    .find(|item| format!("{}:{}", item.kind, item.id) == key)
                    .cloned()
                    .unwrap_or_default()
            })
        })
    };
    let event = entry.with_untracked(|item| item.kind == "event");
    let click = move |_| entry.with_untracked(|item| call(&act, &item.kind, &date, &item.id));
    view! {
        <div data-component="tooltip-v2-trigger" class="min-w-0 shrink-0" prop:tenonTooltip=move || entry.with(|item| item.title.clone())>
            <button type="button" class=if event { EVENT } else { TASK } on:click=click>
                {move || entry.with(|item| item.time.clone()).map(|time| view! { <span class="mr-1 tabular-nums">{time}</span> })}
                {move || entry.with(|item| item.title.clone())}
            </button>
        </div>
    }
}
