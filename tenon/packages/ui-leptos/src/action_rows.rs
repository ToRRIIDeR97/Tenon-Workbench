use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Row {
    id: String,
    time: String,
    verb: String,
    title: String,
    text: String,
    session: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct View {
    rows: Vec<Row>,
    open: String,
}

type State = RwSignal<View, LocalStorage>;

#[wasm_bindgen]
pub struct CommandActionRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl CommandActionRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        view: JsValue,
        open: Function,
    ) -> Result<CommandActionRows, JsError> {
        let view: View = serde_wasm_bindgen::from_value(view)?;
        let state = RwSignal::new_local(view);
        let handle = mount_to(parent, move || list(state, open));
        Ok(CommandActionRows {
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

fn list(state: State, open: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|view| view.rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| row(state, id, open.clone())
        />
    }
}

fn row(state: State, id: String, open: Function) -> impl IntoView {
    let key = id.clone();
    let row = Memo::new(move |_| {
        state.with(|view| {
            view.rows
                .iter()
                .find(|row| row.id == key)
                .cloned()
                .unwrap_or_default()
        })
    });
    let text = move || {
        row.with(|value| {
            (!value.text.is_empty()).then(|| {
                let text = value.text.clone();
                view! { <p class="line-clamp-2 whitespace-pre-wrap type-meta text-v2-text-text-muted">{text}</p> }
            })
        })
    };
    let click = move |_| {
        let session = row.with_untracked(|value| value.session.clone());
        let _ = open.call1(&JsValue::NULL, &JsValue::from_str(&session));
    };
    view! {
        <li data-action-entry=id class="flex min-w-0 items-start gap-3 rounded-[8px] px-3 py-2">
            <span class="w-16 shrink-0 pt-px type-meta tabular-nums text-v2-text-text-muted">
                {move || row.with(|value| value.time.clone())}
            </span>
            <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                <p class="min-w-0 truncate type-row-title text-v2-text-text-base">
                    <span class="[font-weight:600]">{move || row.with(|value| value.verb.clone())}</span>
                    " "
                    {move || row.with(|value| value.title.clone())}
                </p>
                {text}
            </div>
            <button
                type="button"
                data-component="button-v2"
                data-size="small"
                data-variant="ghost"
                data-action="command-action-open"
                on:click=click
            >
                {move || state.with(|view| view.open.clone())}
            </button>
        </li>
    }
}
