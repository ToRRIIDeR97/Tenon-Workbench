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
    title: String,
    text: String,
    ago: String,
}

type State = RwSignal<Vec<Row>, LocalStorage>;

#[wasm_bindgen]
pub struct HubActivityRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl HubActivityRows {
    #[wasm_bindgen(constructor)]
    pub fn new(parent: HtmlElement, rows: JsValue) -> Result<HubActivityRows, JsError> {
        let rows: Vec<Row> = serde_wasm_bindgen::from_value(rows)?;
        let state = RwSignal::new_local(rows);
        let handle = mount_to(parent, move || list(state));
        Ok(HubActivityRows {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, rows: JsValue) -> Result<(), JsError> {
        self.state.set(serde_wasm_bindgen::from_value(rows)?);
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn list(state: State) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|rows| rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| row(state, id)
        />
    }
}

fn row(state: State, id: String) -> impl IntoView {
    let value = Memo::new(move |_| {
        state.with(|rows| rows.iter().find(|row| row.id == id).cloned().unwrap_or_default())
    });
    let text = move || {
        value.with(|row| {
            (!row.text.is_empty()).then(|| {
                let text = row.text.clone();
                view! { ": "{text} }
            })
        })
    };
    view! {
        <li class="flex gap-2.5 py-2 shadow-[inset_0_-1px_0_var(--v2-border-border-muted)]">
            <span class="flex-1 type-body text-v2-text-text-muted">
                <span class="[font-weight:500] text-v2-text-text-base">{move || value.with(|row| row.title.clone())}</span>
                {text}
            </span>
            <span class="shrink-0 type-meta text-v2-text-text-faint">{move || value.with(|row| row.ago.clone())}</span>
        </li>
    }
}
