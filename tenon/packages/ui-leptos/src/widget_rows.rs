use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str =
    "flex min-w-0 items-center gap-2 rounded-[12px] px-2.5 py-1.5 text-[12.5px] leading-5";
const PLAIN: &str =
    "bg-v2-background-bg-layer-01 text-left hover:bg-v2-overlay-simple-overlay-hover";
const ASK: &str = "bg-v2-background-bg-accent-container text-v2-text-text-on-accent-container";
const REVIEW: &str = "h-6 shrink-0 rounded-full bg-v2-background-bg-base px-2.5 text-[12px] [font-weight:530] text-v2-text-text-base";
const CHECK: &str = r##"<use href="#tenon-v2-icon-check"></use>"##;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Run {
    id: String,
    title: String,
    project: String,
    approval: bool,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Done {
    id: String,
    title: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct View {
    runs: Vec<Run>,
    done: Vec<Done>,
    empty: String,
    review: String,
    finished: String,
}

type State = RwSignal<View, LocalStorage>;

#[wasm_bindgen]
pub struct WidgetStatusRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl WidgetStatusRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        view: JsValue,
        open: Function,
    ) -> Result<WidgetStatusRows, JsError> {
        let view: View = serde_wasm_bindgen::from_value(view)?;
        let state = RwSignal::new_local(view);
        let handle = mount_to(parent, move || list(state, open));
        Ok(WidgetStatusRows {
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

fn call(open: &Function, id: &str) {
    let _ = open.call1(&JsValue::NULL, &JsValue::from_str(id));
}

fn list(state: State, open: Function) -> impl IntoView {
    let empty = move || {
        state.with(|view| {
            (view.runs.is_empty() && view.done.is_empty()).then(|| {
                let text = view.empty.clone();
                view! { <p class="m-0 px-1 py-1 text-[12.5px] text-v2-text-text-muted">{text}</p> }
            })
        })
    };
    let done_open = open.clone();
    view! {
        {empty}
        <For
            each=move || state.with(|view| view.runs.iter().map(|run| (run.id.clone(), run.approval)).collect::<Vec<_>>())
            key=Clone::clone
            children=move |(id, approval)| run(state, id, approval, open.clone())
        />
        <For
            each=move || state.with(|view| view.done.iter().map(|item| item.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| done(state, id, done_open.clone())
        />
    }
}

fn run(state: State, id: String, approval: bool, open: Function) -> impl IntoView {
    let key = id.clone();
    let row = Memo::new(move |_| {
        state.with(|view| {
            view.runs
                .iter()
                .find(|run| run.id == key)
                .cloned()
                .unwrap_or_default()
        })
    });
    let title = move || row.with(|run| run.title.clone());
    let click = move |_| call(&open, &id);
    if approval {
        return view! {
            <div class=format!("{ROW} {ASK}")>
                <span class="min-w-0 flex-1 truncate">{title}</span>
                <button type="button" class=REVIEW on:click=click>
                    {move || state.with(|view| view.review.clone())}
                </button>
            </div>
        }
        .into_any();
    }
    view! {
        <button type="button" class=format!("{ROW} {PLAIN}") on:click=click>
            <span class="size-1.5 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse" aria-hidden="true"></span>
            <span class="min-w-0 flex-1 truncate">{title}</span>
            <span class="max-w-24 shrink-0 truncate text-[12px] text-v2-text-text-muted">
                {move || row.with(|run| run.project.clone())}
            </span>
        </button>
    }
    .into_any()
}

fn done(state: State, id: String, open: Function) -> impl IntoView {
    let key = id.clone();
    let title = move || {
        state.with(|view| {
            view.done
                .iter()
                .find(|item| item.id == key)
                .map(|item| item.title.clone())
                .unwrap_or_default()
        })
    };
    view! {
        <button type="button" class=format!("{ROW} {PLAIN}") on:click=move |_| call(&open, &id)>
            <svg class="shrink-0 text-v2-icon-icon-muted" data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" inner_html=CHECK></svg>
            <span class="min-w-0 flex-1 truncate">{title}</span>
            <span class="shrink-0 text-[12px] text-v2-text-text-muted">{move || state.with(|view| view.finished.clone())}</span>
        </button>
    }
}
