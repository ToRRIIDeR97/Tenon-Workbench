use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const WARNING: &str = r##"<use href="#tenon-v2-icon-warning"></use>"##;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Row {
    id: String,
    session: String,
    project: String,
    title: String,
    asks: String,
    permission: bool,
    busy: bool,
    failed: bool,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Labels {
    allow: String,
    deny: String,
    open: String,
    failed: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct View {
    rows: Vec<Row>,
    labels: Labels,
}

type State = RwSignal<View, LocalStorage>;

#[wasm_bindgen]
pub struct HubNeedRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl HubNeedRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        view: JsValue,
        answer: Function,
        open: Function,
    ) -> Result<HubNeedRows, JsError> {
        let view: View = serde_wasm_bindgen::from_value(view)?;
        let state = RwSignal::new_local(view);
        let handle = mount_to(parent, move || list(state, answer, open));
        Ok(HubNeedRows {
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

fn call(function: &Function, args: &[&str]) {
    let args = args.iter().map(|arg| JsValue::from_str(arg)).collect::<js_sys::Array>();
    let _ = function.apply(&JsValue::NULL, &args);
}

fn label(state: State, pick: fn(&Labels) -> &String) -> impl Fn() -> String + Copy {
    move || state.with(|view| pick(&view.labels).clone())
}

fn list(state: State, answer: Function, open: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|view| view.rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| row(state, id, answer.clone(), open.clone())
        />
    }
}

fn row(state: State, id: String, answer: Function, open: Function) -> impl IntoView {
    let lookup = id.clone();
    let value = Memo::new(move |_| {
        state.with(|view| view.rows.iter().find(|row| row.id == lookup).cloned().unwrap_or_default())
    });
    let disabled = move || value.with(|row| row.busy);
    let reply = |reply: &'static str| {
        let answer = answer.clone();
        let id = id.clone();
        move |_| call(&answer, &[&id, reply])
    };
    let allow = reply("once");
    let deny = reply("reject");
    let answers = move || {
        value.with(|row| row.permission).then(|| {
            view! {
                <button type="button" data-component="button-v2" data-size="small" data-variant="contrast" data-action="hub-allow" disabled=disabled data-disabled=disabled on:click=allow.clone()>
                    {label(state, |labels| &labels.allow)}
                </button>
                <button type="button" data-component="button-v2" data-size="small" data-variant="outline" disabled=disabled data-disabled=disabled on:click=deny.clone()>
                    {label(state, |labels| &labels.deny)}
                </button>
            }
        })
    };
    let failed = move || {
        value.with(|row| row.failed).then(|| {
            view! { <p role="alert" class="w-full type-meta text-v2-text-text-critical">{label(state, |labels| &labels.failed)}</p> }
        })
    };
    view! {
        <li
            data-need=id.clone()
            class="animate-enter flex min-w-0 flex-wrap items-center gap-3 rounded-[16px] bg-v2-background-bg-layer-02 px-3.5 py-2.5"
        >
            <span class="flex shrink-0 text-v2-state-fg-warning" aria-hidden="true">
                <svg data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" inner_html=WARNING></svg>
            </span>
            <div class="flex min-w-0 flex-[1_1_240px] flex-col">
                <span class="truncate type-row-title [font-weight:600] text-v2-text-text-base">
                    {move || value.with(|row| row.project.clone())}" › "{move || value.with(|row| row.title.clone())}
                </span>
                <span class="truncate type-meta text-v2-text-text-muted">{move || value.with(|row| row.asks.clone())}</span>
            </div>
            <div class="flex shrink-0 items-center gap-1.5">
                {answers}
                <button
                    type="button"
                    data-component="button-v2"
                    data-size="small"
                    data-variant="ghost"
                    on:click=move |_| value.with_untracked(|row| call(&open, &[&row.session]))
                >
                    {label(state, |labels| &labels.open)}
                </button>
            </div>
            {failed}
        </li>
    }
}
