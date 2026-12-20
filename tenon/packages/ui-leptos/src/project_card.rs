use crate::{number, trim, Translate};
use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Card {
    name: String,
    status: String,
    outcome: String,
    progress_percent: f64,
    next_milestone: Option<String>,
}

fn percent(value: f64) -> f64 {
    if value.is_nan() {
        return value;
    }
    value.clamp(0.0, 100.0)
}

#[wasm_bindgen]
pub struct ProjectCardDetails {
    state: RwSignal<(Card, Translate), LocalStorage>,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl ProjectCardDetails {
    #[wasm_bindgen(constructor)]
    pub fn new(parent: HtmlElement, card: JsValue, translate: Function) -> Result<ProjectCardDetails, JsError> {
        let card: Card = serde_wasm_bindgen::from_value(card)?;
        let state = RwSignal::new_local((card, Translate(translate)));
        let handle = mount_to(parent, move || details(state));
        Ok(ProjectCardDetails { state, handle: Some(Box::new(handle)) })
    }

    pub fn update(&self, card: JsValue, translate: Function) -> Result<(), JsError> {
        let card: Card = serde_wasm_bindgen::from_value(card)?;
        self.state.set((card, Translate(translate)));
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn details(state: RwSignal<(Card, Translate), LocalStorage>) -> impl IntoView {
    let card = move || state.with(|(card, _)| card.clone());
    let translate = move || state.with(|(_, translate)| translate.clone());
    let shown = move || number(percent(card().progress_percent));
    view! {
        <span class="flex min-w-0 flex-col gap-1.5 px-1 pb-1">
            <span class="flex min-w-0 items-center gap-2">
                <span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">{move || card().name}</span>
                {move || {
                    let card = card();
                    (card.status != "active").then(|| {
                        let key = if card.status == "paused" {
                            "secondBrain.projects.filter.paused"
                        } else {
                            "secondBrain.projects.filter.archived"
                        };
                        view! { <span class="shrink-0 type-meta text-v2-text-text-muted">{translate().text(key, &[])}</span> }
                    })
                }}
            </span>
            {move || {
                let card = card();
                let outcome = trim(&card.outcome);
                (!outcome.is_empty() && outcome != trim(&card.name))
                    .then(|| view! { <span class="truncate type-meta text-v2-text-text-muted">{card.outcome}</span> })
            }}
            <span class="flex items-center gap-2.5">
                <span class="block h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-v2-background-bg-layer-03" aria-hidden="true">
                    <span class="block h-full rounded-full bg-v2-background-bg-accent" style:width=move || format!("{}%", shown())></span>
                </span>
                <span class="shrink-0 type-meta tabular-nums text-v2-text-text-muted">{shown}"%"</span>
            </span>
            {move || {
                let milestone = trim(card().next_milestone.as_deref().unwrap_or_default());
                (!milestone.is_empty()).then(|| {
                    let text = translate().text("secondBrain.projects.card.next", &[("milestone", &milestone)]);
                    view! { <span class="truncate type-meta text-v2-text-text-faint">{text}</span> }
                })
            }}
        </span>
    }
}
