use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Grant {
    label: String,
    granted: bool,
    settings: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct View {
    rows: Vec<Grant>,
    granted: String,
    open: String,
}

type State = RwSignal<View, LocalStorage>;

#[wasm_bindgen]
pub struct GrantRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl GrantRows {
    #[wasm_bindgen(constructor)]
    pub fn new(parent: HtmlElement, view: JsValue, open: Function) -> Result<GrantRows, JsError> {
        let view: View = serde_wasm_bindgen::from_value(view)?;
        let state = RwSignal::new_local(view);
        let handle = mount_to(parent, move || list(state, open));
        Ok(GrantRows {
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
            each=move || state.with(|view| (0..view.rows.len()).collect::<Vec<_>>())
            key=|index| *index
            children=move |index| row(state, index, open.clone())
        />
    }
}

fn row(state: State, index: usize, open: Function) -> impl IntoView {
    let grant =
        Memo::new(move |_| state.with(|view| view.rows.get(index).cloned().unwrap_or_default()));
    let action = move || {
        let open = open.clone();
        if grant.with(|grant| grant.granted) {
            let text = state.with(|view| view.granted.clone());
            return view! { <span class="type-meta text-v2-text-text-muted">{text}</span> }
                .into_any();
        }
        let click = move |_| {
            let settings = grant.with_untracked(|grant| grant.settings.clone());
            let _ = open.call1(&JsValue::NULL, &JsValue::from_str(&settings));
        };
        view! {
            <button type="button" data-component="button-v2" data-size="small" data-variant="tonal" on:click=click>
                {move || state.with(|view| view.open.clone())}
            </button>
        }
        .into_any()
    };
    view! {
        <div class="flex min-h-10 items-center gap-2 py-1.5">
            <span class="min-w-0 flex-1 type-body-compact text-v2-text-text-base">{move || grant.with(|grant| grant.label.clone())}</span>
            {action}
        </div>
    }
}
