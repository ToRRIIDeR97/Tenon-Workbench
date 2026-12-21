use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ITEM: &str = "flex h-full min-w-0 flex-1 transition-opacity duration-short ease-standard motion-reduce:transition-none";
const BUTTON: &str = "flex h-full w-full min-w-0 cursor-pointer flex-col justify-end rounded-t-[4px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-v2-border-border-focus";
const GROW: &str =
    "transition-transform duration-long ease-emphasized-decelerate motion-reduce:transition-none";

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Bar {
    day: String,
    label: String,
    fresh: String,
    cached: String,
    empty: bool,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct View {
    bars: Vec<Bar>,
    revealed: bool,
    hovered: i32,
    fresh: String,
    cached: String,
}

type State = RwSignal<View, LocalStorage>;

#[wasm_bindgen]
pub struct UsageDayBars {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl UsageDayBars {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        view: JsValue,
        hover: Function,
        pick: Function,
    ) -> Result<UsageDayBars, JsError> {
        let view: View = serde_wasm_bindgen::from_value(view)?;
        let state = RwSignal::new_local(view);
        let handle = mount_to(parent, move || list(state, hover, pick));
        Ok(UsageDayBars {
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

fn list(state: State, hover: Function, pick: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|view| view.bars.iter().map(|bar| bar.day.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |day| column(state, day, hover.clone(), pick.clone())
        />
    }
}

fn column(state: State, day: String, hover: Function, pick: Function) -> impl IntoView {
    let key = day.clone();
    let index = Memo::new(move |_| {
        state.with(|view| {
            view.bars
                .iter()
                .position(|bar| bar.day == key)
                .unwrap_or_default() as i32
        })
    });
    let bar = Memo::new(move |_| {
        state.with(|view| {
            view.bars
                .get(index.get() as usize)
                .cloned()
                .unwrap_or_default()
        })
    });
    let dimmed = move || state.with(|view| view.hovered >= 0 && view.hovered != index.get());
    let transform = Memo::new(move |_| {
        if state.with(|view| view.revealed) {
            "scaleY(1)"
        } else {
            "scaleY(0)"
        }
    });
    let delay = Memo::new(move |_| format!("{}ms", index.get() * 14 + 180));
    let cached = Memo::new(move |_| bar.with(|bar| bar.cached.clone()));
    let fresh = Memo::new(move |_| bar.with(|bar| bar.fresh.clone()));
    let cached_fill = Memo::new(move |_| state.with(|view| view.cached.clone()));
    let fresh_fill = Memo::new(move |_| state.with(|view| view.fresh.clone()));
    let dimmed = Memo::new(move |_| dimmed());
    let label = Memo::new(move |_| bar.with(|bar| bar.label.clone()));
    let empty = Memo::new(move |_| bar.with(|bar| bar.empty));
    let call = move |function: &Function| {
        let _ = function.call1(&JsValue::NULL, &JsValue::from(index.get_untracked()));
    };
    let enter = hover.clone();
    view! {
        <li
            class=move || if dimmed.get() { format!("{ITEM} opacity-45") } else { ITEM.to_string() }
            on:mouseenter=move |_| call(&enter)
        >
            <button
                type="button"
                data-action="usage-day"
                class=BUTTON
                aria-label=label
                on:focus=move |_| call(&hover)
                on:click=move |_| call(&pick)
            >
                <span
                    class=format!("block w-full origin-bottom rounded-t-[4px] {GROW}")
                    style:height=cached
                    style:transform=transform
                    style:transition-delay=delay
                    style:background=cached_fill
                ></span>
                <span
                    class=move || {
                        let base = format!("block w-full origin-bottom rounded-b-[2px] {GROW}");
                        if empty.get() { format!("{base} rounded-t-[4px]") } else { base }
                    }
                    style:height=fresh
                    style:transform=transform
                    style:transition-delay=delay
                    style:background=fresh_fill
                ></span>
            </button>
        </li>
    }
}
