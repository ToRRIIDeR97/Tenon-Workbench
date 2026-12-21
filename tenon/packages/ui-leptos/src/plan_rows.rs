use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const DONE: &str = r#"<circle cx="8" cy="8" r="7" fill="var(--v2-background-bg-accent-container)"></circle><path d="M5 8.2l2 2 4-4.4" fill="none" stroke="var(--v2-text-text-on-accent-container)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"></path>"#;
const WAITING: &str = r#"<circle cx="8" cy="8" r="6" fill="none" stroke="var(--v2-icon-icon-muted)" stroke-width="1.4" stroke-dasharray="2.4 2.2"></circle>"#;
const SPINNER: &str = r#"<circle cx="8" cy="8" r="6" data-slot="loader-v2-background" stroke-width="2"></circle><circle cx="8" cy="8" r="6" data-slot="loader-v2-progress" pathLength="100" stroke-width="2" stroke-dasharray="33 67"></circle>"#;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Row {
    text: String,
    status: String,
}

type State = RwSignal<Vec<Row>, LocalStorage>;

#[wasm_bindgen]
pub struct PlanRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl PlanRows {
    #[wasm_bindgen(constructor)]
    pub fn new(parent: HtmlElement, rows: JsValue) -> Result<PlanRows, JsError> {
        let rows: Vec<Row> = serde_wasm_bindgen::from_value(rows)?;
        let state = RwSignal::new_local(rows);
        let handle = mount_to(parent, move || {
            view! {
                <For
                    each=move || 0..state.with(Vec::len)
                    key=|index| *index
                    children=move |index| row(state, index)
                />
            }
        });
        Ok(PlanRows {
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

fn row(state: State, index: usize) -> impl IntoView {
    let value = Memo::new(move |_| state.with(|rows| rows.get(index).cloned().unwrap_or_default()));
    let status = Memo::new(move |_| value.with(|row| row.status.clone()));
    let mark = move || match status.get().as_str() {
        "completed" => view! { <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" class="shrink-0" inner_html=DONE></svg> }.into_any(),
        "in_progress" => view! {
            <svg class="text-v2-icon-icon-accent" width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" data-component="loader-v2" aria-hidden="true" inner_html=SPINNER></svg>
        }
        .into_any(),
        _ => view! { <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" class="shrink-0" inner_html=WAITING></svg> }.into_any(),
    };
    let class = move || match status.get().as_str() {
        "completed" => "type-body text-v2-text-text-muted",
        "in_progress" => "type-body text-v2-text-text-base [font-weight:500]",
        _ => "type-body text-v2-text-text-base",
    };
    view! {
        <li class="flex min-h-7 items-center gap-2.5">
            {mark}
            <span class=class>{move || value.with(|row| row.text.clone())}</span>
        </li>
    }
}
