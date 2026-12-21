use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const DOT: &str = "size-2 shrink-0 rounded-full";

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Write {
    id: String,
    kind: String,
    writing: bool,
    headline: String,
    open: Option<String>,
    status: Option<String>,
    undo: Option<String>,
    pending: bool,
}

type State = RwSignal<Vec<Write>, LocalStorage>;

#[wasm_bindgen]
pub struct AgentWriteRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl AgentWriteRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        writes: JsValue,
        open: Function,
        undo: Function,
    ) -> Result<AgentWriteRows, JsError> {
        let writes: Vec<Write> = serde_wasm_bindgen::from_value(writes)?;
        let state = RwSignal::new_local(writes);
        let handle = mount_to(parent, move || list(state, open, undo));
        Ok(AgentWriteRows {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, writes: JsValue) -> Result<(), JsError> {
        self.state.set(serde_wasm_bindgen::from_value(writes)?);
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn list(state: State, open: Function, undo: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|writes| writes.iter().map(|write| write.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| row(state, id, open.clone(), undo.clone())
        />
    }
}

fn call(callback: &Function, id: &str) {
    let _ = callback.call1(&JsValue::NULL, &JsValue::from_str(id));
}

fn row(state: State, id: String, open: Function, undo: Function) -> impl IntoView {
    let write = {
        let id = id.clone();
        Memo::new(move |_| {
            state.with(|writes| {
                writes
                    .iter()
                    .find(|write| write.id == id)
                    .cloned()
                    .unwrap_or_default()
            })
        })
    };
    let writing = Memo::new(move |_| write.with(|write| write.writing));
    let actions = move || {
        (!writing.get()).then(|| {
            let open = open.clone();
            let undo = undo.clone();
            let id = id.clone();
            let opened = id.clone();
            view! {
                <div class="flex shrink-0 items-center gap-1">
                    {move || write.with(|write| write.open.clone()).map(|label| {
                        let open = open.clone();
                        let id = opened.clone();
                        view! {
                            <button type="button" data-component="button-v2" data-size="small" data-variant="ghost" on:click=move |_| call(&open, &id)>
                                {label}
                            </button>
                        }
                    })}
                    {move || write.with(|write| write.status.clone()).map(|text| view! {
                        <span class="px-1 text-[13px] text-v2-text-text-muted" role="status">{text}</span>
                    })}
                    {move || write.with(|write| write.undo.clone()).map(|label| {
                        let undo = undo.clone();
                        let id = id.clone();
                        view! {
                            <button
                                type="button"
                                data-component="button-v2"
                                data-size="small"
                                data-variant="ghost"
                                disabled=move || write.with(|write| write.pending)
                                data-disabled=move || write.with(|write| write.pending.then_some(""))
                                on:click=move |_| call(&undo, &id)
                            >
                                {label}
                            </button>
                        }
                    })}
                </div>
            }
        })
    };
    view! {
        <li
            data-agent-write=""
            data-variant="done"
            data-kind=move || write.with(|write| write.kind.clone())
            class="flex min-h-10 items-center gap-2 px-3"
        >
            <span
                aria-hidden="true"
                data-slot="agent-write-dot"
                class=move || if writing.get() { format!("{DOT} bg-v2-icon-icon-accent running-pulse") } else { format!("{DOT} bg-v2-icon-icon-muted") }
            ></span>
            <span class="min-w-0 flex-1 truncate text-[13px] text-v2-text-text-base">
                {move || write.with(|write| write.headline.clone())}
            </span>
            {actions}
        </li>
    }
}
