use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const GROW: &str =
    "transition-transform duration-long ease-emphasized-decelerate motion-reduce:transition-none";

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Part {
    kind: String,
    label: String,
    value: String,
    width: String,
    fill: String,
    shown: bool,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct View {
    total: String,
    summary: String,
    cost: String,
    note: String,
    parts: Vec<Part>,
    revealed: bool,
}

type State = RwSignal<View, LocalStorage>;

#[wasm_bindgen]
pub struct UsageComposition {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl UsageComposition {
    #[wasm_bindgen(constructor)]
    pub fn new(parent: HtmlElement, view: JsValue) -> Result<UsageComposition, JsError> {
        let view: View = serde_wasm_bindgen::from_value(view)?;
        let state = RwSignal::new_local(view);
        let handle = mount_to(parent, move || body(state));
        Ok(UsageComposition {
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

fn part(state: State, kind: &str) -> Memo<Part> {
    let kind = kind.to_string();
    Memo::new(move |_| {
        state.with(|view| {
            view.parts
                .iter()
                .find(|part| part.kind == kind)
                .cloned()
                .unwrap_or_default()
        })
    })
}

fn body(state: State) -> impl IntoView {
    let text =
        move |pick: fn(&View) -> &String| Memo::new(move |_| state.with(|view| pick(view).clone()));
    let total = text(|view| &view.total);
    let summary = text(|view| &view.summary);
    let cost = text(|view| &view.cost);
    let note = text(|view| &view.note);
    let shown = move || {
        state.with(|view| {
            view.parts
                .iter()
                .filter(|part| part.shown)
                .map(|part| part.kind.clone())
                .collect::<Vec<_>>()
        })
    };
    let all = move || {
        state.with(|view| {
            view.parts
                .iter()
                .map(|part| part.kind.clone())
                .collect::<Vec<_>>()
        })
    };
    view! {
        <div class="flex flex-wrap items-end justify-between gap-x-6 gap-y-1">
            <p class="flex items-baseline gap-2.5">
                <span data-slot="usage-total" class="type-display text-v2-text-text-base tabular-nums">{total}</span>
                <span class="type-body text-v2-text-text-muted">{summary}</span>
            </p>
            <div class="text-right type-meta">
                <p class="text-v2-text-text-base tabular-nums">{cost}</p>
                <p class="text-v2-text-text-muted">{note}</p>
            </div>
        </div>
        <div class="flex h-2.5 gap-0.5 overflow-hidden rounded-full" aria-hidden="true">
            <For each=shown key=String::clone children=move |kind| segment(state, kind) />
        </div>
        <ul class="flex flex-wrap gap-x-5 gap-y-1.5 type-meta">
            <For each=all key=String::clone children=move |kind| legend(state, kind) />
        </ul>
    }
}

fn segment(state: State, kind: String) -> impl IntoView {
    let item = part(state, &kind);
    let index = Memo::new(move |_| {
        state.with(|view| {
            view.parts
                .iter()
                .filter(|part| part.shown)
                .position(|part| part.kind == kind)
                .unwrap_or_default()
        })
    });
    let width = Memo::new(move |_| item.with(|part| part.width.clone()));
    let fill = Memo::new(move |_| item.with(|part| part.fill.clone()));
    let transform = Memo::new(move |_| {
        if state.with(|view| view.revealed) {
            "scaleX(1)"
        } else {
            "scaleX(0)"
        }
    });
    let delay = Memo::new(move |_| format!("{}ms", index.get() * 70 + 120));
    view! {
        <span
            class=format!("block h-full shrink-0 origin-left {GROW}")
            style:width=width
            style:background=fill
            style:transform=transform
            style:transition-delay=delay
        ></span>
    }
}

fn legend(state: State, kind: String) -> impl IntoView {
    let item = part(state, &kind);
    let fill = Memo::new(move |_| item.with(|part| part.fill.clone()));
    view! {
        <li class="flex items-center gap-1.5">
            <span class="size-2.5 shrink-0 rounded-[3px]" style:background=fill></span>
            <span class="text-v2-text-text-muted">{move || item.with(|part| part.label.clone())}</span>
            <span class="text-v2-text-text-base tabular-nums">{move || item.with(|part| part.value.clone())}</span>
        </li>
    }
}
