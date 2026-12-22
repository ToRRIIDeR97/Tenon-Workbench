use crate::harness::{logo, Logo};
use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const FOCUS: &str = "transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus";
const WARNING: &str = r##"<use href="#tenon-v2-icon-warning"></use>"##;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Agent {
    id: String,
    logo: Logo,
    name: String,
    meta: String,
    title: String,
    needs: bool,
    status: String,
    progress: String,
    delay: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Harness {
    logo: Logo,
    name: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Project {
    id: String,
    name: String,
    outcome: String,
    next: String,
    harnesses: Vec<Harness>,
    label: String,
    state: String,
    status: String,
    progress: String,
    delay: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct View<T> {
    rows: Vec<T>,
    running: String,
}

type Agents = RwSignal<View<Agent>, LocalStorage>;
type Projects = RwSignal<View<Project>, LocalStorage>;

fn call(function: &Function, id: &str) {
    let _ = function.call1(&JsValue::NULL, &JsValue::from_str(id));
}

fn dot(label: String) -> impl IntoView {
    view! { <span class="size-2 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse" role="img" aria-label=label></span> }
}

#[wasm_bindgen]
pub struct HubAgentRows {
    state: Agents,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl HubAgentRows {
    #[wasm_bindgen(constructor)]
    pub fn new(parent: HtmlElement, view: JsValue, open: Function) -> Result<HubAgentRows, JsError> {
        let view: View<Agent> = serde_wasm_bindgen::from_value(view)?;
        let state = RwSignal::new_local(view);
        let handle = mount_to(parent, move || {
            view! {
                <For
                    each=move || state.with(|view| view.rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>())
                    key=String::clone
                    children=move |id| agent(state, id, open.clone())
                />
            }
        });
        Ok(HubAgentRows {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, view: JsValue) -> Result<(), JsError> {
        self.state.set(serde_wasm_bindgen::from_value(view)?);
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn agent(state: Agents, id: String, open: Function) -> impl IntoView {
    let lookup = id.clone();
    let row = Memo::new(move |_| {
        state.with(|view| view.rows.iter().find(|row| row.id == lookup).cloned().unwrap_or_default())
    });
    let icon = Memo::new(move |_| row.with(|row| row.logo.clone()));
    let needs = Memo::new(move |_| row.with(|row| row.needs));
    let status = move || row.with(|row| row.status.clone());
    let state_view = move || {
        if needs.get() {
            view! {
                <span class="flex min-w-0 items-center gap-2 type-meta text-v2-state-fg-warning">
                    <svg class="shrink-0" data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" inner_html=WARNING></svg>
                    <span class="truncate">{status}</span>
                </span>
            }
            .into_any()
        } else {
            view! {
                <span class="flex min-w-0 items-center gap-2 type-meta text-v2-text-text-base">
                    {move || dot(state.with(|view| view.running.clone()))}
                    <span class="truncate">{status}</span>
                </span>
            }
            .into_any()
        }
    };
    view! {
        <li>
            <button
                type="button"
                data-hub-agent=id.clone()
                class=format!("animate-enter grid w-full min-w-0 grid-cols-[28px_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 rounded-[12px] px-2 py-2.5 text-left {FOCUS} @[760px]:grid-cols-[28px_minmax(0,1fr)_220px]")
                style:animation-delay=move || row.with(|row| row.delay.clone())
                on:click=move |_| call(&open, &id)
            >
                <span class="flex size-7 items-center justify-center rounded-[8px] bg-v2-background-bg-layer-02">
                    {move || icon.with(|value| logo(value, "size-4"))}
                </span>
                <span class="flex min-w-0 flex-col">
                    <span class="flex min-w-0 items-baseline gap-2">
                        <span class="shrink-0 type-row-title text-v2-text-text-base">{move || row.with(|row| row.name.clone())}</span>
                        <span class="truncate type-meta text-v2-text-text-muted">{move || row.with(|row| row.meta.clone())}</span>
                    </span>
                    <span class="truncate type-meta text-v2-text-text-muted">{move || row.with(|row| row.title.clone())}</span>
                </span>
                <span class="col-start-2 flex min-w-0 flex-col gap-1.5 @[760px]:col-start-3">
                    {state_view}
                    <div class="overflow-hidden rounded-full bg-v2-background-bg-layer-02 h-0.5">
                        <div
                            class="h-full rounded-full bg-v2-background-bg-accent transition-[width] duration-medium ease-emphasized-decelerate motion-reduce:transition-none"
                            style:width=move || row.with(|row| row.progress.clone())
                        ></div>
                    </div>
                </span>
            </button>
        </li>
    }
}

#[wasm_bindgen]
pub struct HubProjectRows {
    state: Projects,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl HubProjectRows {
    #[wasm_bindgen(constructor)]
    pub fn new(parent: HtmlElement, view: JsValue, select: Function) -> Result<HubProjectRows, JsError> {
        let view: View<Project> = serde_wasm_bindgen::from_value(view)?;
        let state = RwSignal::new_local(view);
        let handle = mount_to(parent, move || {
            view! {
                <For
                    each=move || state.with(|view| view.rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>())
                    key=String::clone
                    children=move |id| project(state, id, select.clone())
                />
            }
        });
        Ok(HubProjectRows {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, view: JsValue) -> Result<(), JsError> {
        self.state.set(serde_wasm_bindgen::from_value(view)?);
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn project(state: Projects, id: String, select: Function) -> impl IntoView {
    let lookup = id.clone();
    let row = Memo::new(move |_| {
        state.with(|view| view.rows.iter().find(|row| row.id == lookup).cloned().unwrap_or_default())
    });
    let harnesses = Memo::new(move |_| row.with(|row| row.harnesses.clone()));
    let kind = Memo::new(move |_| row.with(|row| row.state.clone()));
    let status = move || row.with(|row| row.status.clone());
    let label = move || match kind.get().as_str() {
        "needs" => view! {
            <span class="shrink-0 rounded-full bg-v2-state-bg-warning px-2.5 py-0.5 type-caption text-v2-state-fg-warning">{status}</span>
        }
        .into_any(),
        "running" => view! {
            <span class="flex shrink-0 items-center gap-1.5 type-caption text-v2-text-text-muted">
                {move || dot(state.with(|view| view.running.clone()))}
                {status}
            </span>
        }
        .into_any(),
        _ => view! { <span class="shrink-0 type-caption text-v2-text-text-muted">{status}</span> }.into_any(),
    };
    let stack = move || {
        harnesses.with(|list| {
            list.iter()
                .enumerate()
                .map(|(index, harness)| {
                    view! {
                        <span
                            class="flex size-6 items-center justify-center rounded-full bg-v2-background-bg-layer-02 shadow-[0_0_0_2px_var(--v2-background-bg-base)]"
                            style:margin-left={if index > 0 { "-6px" } else { "0" }}
                            title=harness.name.clone()
                        >
                            {logo(&harness.logo, "size-3.5")}
                        </span>
                    }
                })
                .collect::<Vec<_>>()
        })
    };
    view! {
        <li class="shadow-[inset_0_-1px_0_var(--v2-border-border-muted)] last:shadow-none">
            <button
                type="button"
                data-hub-project=id.clone()
                class=format!("animate-enter grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 rounded-[10px] px-2 py-2.5 text-left {FOCUS} @[760px]:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_auto_120px_44px]")
                style:animation-delay=move || row.with(|row| row.delay.clone())
                on:click=move |_| call(&select, &id)
            >
                <span class="flex min-w-0 flex-col">
                    <span class="truncate type-row-title text-v2-text-text-base">{move || row.with(|row| row.name.clone())}</span>
                    <span class="truncate type-meta text-v2-text-text-muted">{move || row.with(|row| row.outcome.clone())}</span>
                </span>
                <span class="hidden min-w-0 truncate type-meta text-v2-text-text-muted @[760px]:block">{move || row.with(|row| row.next.clone())}</span>
                <span class="hidden items-center @[760px]:flex" role="img" aria-label=move || row.with(|row| row.label.clone())>
                    {stack}
                </span>
                <span class="flex justify-end @[760px]:justify-start">{label}</span>
                <span class="hidden text-right type-meta tabular-nums text-v2-text-text-muted @[760px]:block">{move || row.with(|row| row.progress.clone())}"%"</span>
            </button>
        </li>
    }
}

const CARD: &str = "animate-enter flex min-w-0 flex-col gap-2.5 rounded-[16px] px-4 py-3.5 text-left transition-colors duration-short ease-standard hover:bg-v2-background-bg-layer-02 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-v2-border-border-focus";
const ICON: &str = r#"data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true""#;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Card {
    id: String,
    logo: Logo,
    name: String,
    sub: String,
    title: String,
    state: String,
    status: String,
    step: String,
    ago: String,
    progress: String,
    delay: String,
    selected: bool,
    started: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Crew {
    cards: Vec<Card>,
    running: String,
}

type Cards = RwSignal<Crew, LocalStorage>;

#[wasm_bindgen]
pub struct HubCrewCards {
    state: Cards,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl HubCrewCards {
    #[wasm_bindgen(constructor)]
    pub fn new(parent: HtmlElement, view: JsValue, select: Function) -> Result<HubCrewCards, JsError> {
        let view: Crew = serde_wasm_bindgen::from_value(view)?;
        let state = RwSignal::new_local(view);
        let handle = mount_to(parent, move || {
            view! {
                <For
                    each=move || state.with(|view| view.cards.iter().map(|card| card.id.clone()).collect::<Vec<_>>())
                    key=String::clone
                    children=move |id| card(state, id, select.clone())
                />
            }
        });
        Ok(HubCrewCards {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, view: JsValue) -> Result<(), JsError> {
        self.state.set(serde_wasm_bindgen::from_value(view)?);
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn icon(name: &str) -> String {
    format!(r##"<svg {ICON}><use href="#tenon-v2-icon-{name}"></use></svg>"##)
}

fn card(state: Cards, id: String, select: Function) -> impl IntoView {
    let lookup = id.clone();
    let row = Memo::new(move |_| {
        state.with(|view| view.cards.iter().find(|card| card.id == lookup).cloned().unwrap_or_default())
    });
    let icon_logo = Memo::new(move |_| row.with(|row| row.logo.clone()));
    let kind = Memo::new(move |_| row.with(|row| row.state.clone()));
    let started = Memo::new(move |_| row.with(|row| row.started.clone()));
    let selected = move || row.with(|row| row.selected);
    let class = move || {
        row.with(|row| {
            let mut class = CARD.to_string();
            if row.state == "needs" {
                class.push_str(" bg-v2-background-bg-layer-02");
            } else if !row.selected {
                class.push_str(" bg-v2-background-bg-layer-01 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]");
            }
            if row.selected {
                class.push_str(" bg-v2-background-bg-layer-01 shadow-[inset_0_0_0_1.5px_var(--v2-border-border-focus)]");
            }
            class
        })
    };
    let status = move || row.with(|row| row.status.clone());
    let mark = move || {
        let text = started.get();
        (!text.is_empty()).then(|| {
            view! {
                <span class="ml-auto flex shrink-0 items-center text-v2-icon-icon-muted" role="img" aria-label=text.clone() title=text inner_html=icon("command-centre")></span>
            }
        })
    };
    let body = move || match kind.get().as_str() {
        "needs" => view! {
            <span class="flex shrink-0 text-v2-state-fg-warning" aria-hidden="true" inner_html=icon("warning")></span>
            <span class="truncate type-meta text-v2-state-fg-warning">{status}</span>
        }
        .into_any(),
        "running" => view! {
            {move || dot(state.with(|view| view.running.clone()))}
            <span class="truncate type-meta text-v2-text-text-base">
                {status}
                {move || {
                    let step = row.with(|row| row.step.clone());
                    (!step.is_empty()).then(|| view! { <span class="tabular-nums text-v2-text-text-muted">" · "{step}</span> })
                }}
            </span>
        }
        .into_any(),
        _ => view! {
            <span class="flex shrink-0 text-v2-icon-icon-muted" aria-hidden="true" inner_html=icon("check")></span>
            <span class="truncate type-meta text-v2-text-text-muted">{status}" · "{move || row.with(|row| row.ago.clone())}</span>
        }
        .into_any(),
    };
    view! {
        <button
            type="button"
            data-hub-agent=id.clone()
            aria-pressed=move || if selected() { "true" } else { "false" }
            class=class
            style:animation-delay=move || row.with(|row| row.delay.clone())
            on:click=move |_| call(&select, &id)
        >
            <div class="flex w-full min-w-0 items-center gap-2.5">
                <div class="flex min-w-0 items-center gap-2.5">
                    <span class="flex size-7 shrink-0 items-center justify-center rounded-[8px] bg-v2-background-bg-layer-02">
                        {move || icon_logo.with(|value| logo(value, "size-4"))}
                    </span>
                    <div class="flex min-w-0 flex-col">
                        <span class="truncate type-row-title [font-weight:600] text-v2-text-text-base">{move || row.with(|row| row.name.clone())}</span>
                        <span class="truncate type-meta text-v2-text-text-muted">{move || row.with(|row| row.sub.clone())}</span>
                    </div>
                </div>
                {mark}
            </div>
            <span class="line-clamp-2 min-h-10 type-body text-v2-text-text-base">{move || row.with(|row| row.title.clone())}</span>
            <div class="flex min-w-0 items-center gap-2">{body}</div>
            <div class="overflow-hidden rounded-full bg-v2-background-bg-layer-02 h-0.5">
                <div
                    class="h-full rounded-full bg-v2-background-bg-accent transition-[width] duration-medium ease-emphasized-decelerate motion-reduce:transition-none"
                    style:width=move || row.with(|row| row.progress.clone())
                ></div>
            </div>
        </button>
    }
}
