use crate::{number, Translate};
use js_sys::Function;
use leptos::either::Either;
use leptos::mount::mount_to;
use leptos::prelude::*;
use leptos::tachys::html::InertElement;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

macro_rules! row {
    ($extra:literal) => {
        concat!("relative flex w-full min-w-0 rounded-[10px] px-3 py-2.5 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none ", $extra)
    };
}

const PAGE_ROW: &str = row!("items-center gap-2.5 type-row-title");
const PROJECT_ROW: &str = row!("flex-col gap-1.5");
const PAGE_ICON: &str = r#"<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" class="shrink-0 text-v2-icon-icon-muted"><path d="M4 1.5h5.5L12.5 4.5v10H4z" stroke="currentColor"></path></svg>"#;

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Row {
    kind: String,
    id: String,
    name: String,
    paused: bool,
    progress_percent: f64,
    project: Option<String>,
    #[serde(skip)]
    label: Option<String>,
}

impl Row {
    fn key(&self) -> String {
        let project = self
            .project
            .as_deref()
            .map_or(String::new(), |name| format!("\u{0}{name}"));
        let label = self
            .label
            .as_deref()
            .map_or(String::new(), |label| format!("\u{1}{label}"));
        format!(
            "{}\u{0}{}\u{0}{}\u{0}{}\u{0}{}{}{}",
            self.kind,
            self.id,
            self.name,
            self.paused,
            number(self.progress_percent),
            project,
            label
        )
    }
}

#[wasm_bindgen]
pub struct VaultRows {
    state: RwSignal<(Vec<Row>, Translate), LocalStorage>,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl VaultRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        rows: JsValue,
        translate: Function,
        open: Function,
    ) -> Result<VaultRows, JsError> {
        let rows: Vec<Row> = serde_wasm_bindgen::from_value(rows)?;
        let state = RwSignal::new_local((rows, Translate(translate)));
        let handle = mount_to(parent, move || list(state, open));
        Ok(VaultRows {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, rows: JsValue, translate: Function) -> Result<(), JsError> {
        let rows: Vec<Row> = serde_wasm_bindgen::from_value(rows)?;
        self.state.set((rows, Translate(translate)));
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn list(state: RwSignal<(Vec<Row>, Translate), LocalStorage>, open: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|(rows, translate)| labelled(rows, translate))
            key=Row::key
            children=move |row| item(row, open.clone())
        />
    }
}

fn labelled(rows: &[Row], translate: &Translate) -> Vec<Row> {
    rows.iter()
        .map(|row| Row {
            label: row
                .paused
                .then(|| translate.text("secondBrain.projects.filter.paused", &[])),
            ..row.clone()
        })
        .collect()
}

fn item(row: Row, open: Function) -> impl IntoView {
    let Row {
        kind,
        id,
        name,
        progress_percent,
        project,
        label,
        ..
    } = row;
    let page = kind == "page";
    let row = (!page).then(|| id.clone());
    let click = move |_| {
        let _ = open.call2(
            &JsValue::NULL,
            &JsValue::from_str(&kind),
            &JsValue::from_str(&id),
        );
    };
    let body = if page {
        Either::Left(view! {
            {InertElement::new(PAGE_ICON)}
            <span class="min-w-0 flex-1 truncate text-v2-text-text-base">{name}</span>
            {project.map(|name| view! { <span class="shrink-0 truncate type-meta text-v2-text-text-muted">{name}</span> })}
        })
    } else {
        let shown = number(progress_percent);
        Either::Right(view! {
            <span class="flex w-full min-w-0 items-center gap-2">
                <span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">{name}</span>
                {label.map(|label| view! { <span class="shrink-0 type-meta text-v2-text-text-muted">{label}</span> })}
                <span class="shrink-0 type-meta tabular-nums text-v2-text-text-muted">{shown.clone()}"%"</span>
            </span>
            <span class="block h-1 w-full overflow-hidden rounded-full bg-v2-background-bg-layer-03" aria-hidden="true">
                <span class="block h-full rounded-full bg-v2-background-bg-accent" style:width=format!("{shown}%")></span>
            </span>
        })
    };
    let class = if page { PAGE_ROW } else { PROJECT_ROW };
    view! {
        <li>
            <button type="button" class=class data-project-row=row on:click=click>{body}</button>
        </li>
    }
}
