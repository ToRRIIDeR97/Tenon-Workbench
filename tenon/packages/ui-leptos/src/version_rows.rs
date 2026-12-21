use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str = "w-full rounded-[12px] px-2.5 py-1.5 text-left text-[13px] tabular-nums transition-colors duration-short ease-standard motion-reduce:transition-none";
const SELECTED: &str = "bg-v2-background-bg-layer-02 text-v2-text-text-base";
const IDLE: &str = "text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover";

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct Version {
    revision: String,
    label: String,
}

impl Version {
    fn key(&self) -> String {
        format!("{}\u{0}{}", self.revision, self.label)
    }
}

#[wasm_bindgen]
pub struct VersionRows {
    rows: RwSignal<Vec<Version>, LocalStorage>,
    selected: RwSignal<String, LocalStorage>,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl VersionRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        rows: JsValue,
        selected: String,
        select: Function,
    ) -> Result<VersionRows, JsError> {
        let rows = RwSignal::new_local(serde_wasm_bindgen::from_value::<Vec<Version>>(rows)?);
        let selected = RwSignal::new_local(selected);
        let handle = mount_to(parent, move || list(rows, selected, select));
        Ok(VersionRows {
            rows,
            selected,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, rows: JsValue, selected: String) -> Result<(), JsError> {
        self.rows.set(serde_wasm_bindgen::from_value(rows)?);
        self.selected.set(selected);
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn list(
    rows: RwSignal<Vec<Version>, LocalStorage>,
    selected: RwSignal<String, LocalStorage>,
    select: Function,
) -> impl IntoView {
    view! {
        <For each=move || rows.get() key=Version::key children=move |row| item(row, selected, select.clone()) />
    }
}

fn item(row: Version, selected: RwSignal<String, LocalStorage>, select: Function) -> impl IntoView {
    let Version { revision, label } = row;
    let current = revision.clone();
    let pressed = move || selected.with(|selected| *selected == current);
    let pressed_class = pressed.clone();
    let click = move |_| {
        let _ = select.call1(&JsValue::NULL, &JsValue::from_str(&revision));
    };
    view! {
        <li>
            <button
                type="button"
                class=move || format!("{ROW} {}", if pressed_class() { SELECTED } else { IDLE })
                aria-pressed=move || if pressed() { "true" } else { "false" }
                on:click=click
            >
                {label}
            </button>
        </li>
    }
}
