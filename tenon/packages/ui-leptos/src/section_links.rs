use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const LINK: &str = "flex h-7 items-center rounded-full px-3 type-control text-v2-text-text-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base aria-[current]:bg-v2-overlay-simple-overlay-pressed aria-[current]:text-v2-text-text-base focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none";

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct Section {
    id: String,
    label: String,
}

type State = RwSignal<(Vec<Section>, String), LocalStorage>;

#[wasm_bindgen]
pub struct SectionLinks {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl SectionLinks {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        sections: JsValue,
        active: String,
        select: Function,
    ) -> Result<SectionLinks, JsError> {
        let sections: Vec<Section> = serde_wasm_bindgen::from_value(sections)?;
        let state = RwSignal::new_local((sections, active));
        let handle = mount_to(parent, move || links(state, select));
        Ok(SectionLinks {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, sections: JsValue, active: String) -> Result<(), JsError> {
        let sections: Vec<Section> = serde_wasm_bindgen::from_value(sections)?;
        self.state.set((sections, active));
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn links(state: State, select: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|(sections, _)| sections.iter().map(|section| section.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| link(state, id, select.clone())
        />
    }
}

fn link(state: State, id: String, select: Function) -> impl IntoView {
    let href = format!("#project-{id}");
    let current = {
        let id = id.clone();
        move || state.with(|(_, active)| (*active == id).then_some("location"))
    };
    let label = {
        let id = id.clone();
        move || {
            state.with(|(sections, _)| {
                sections
                    .iter()
                    .find(|section| section.id == id)
                    .map(|section| section.label.clone())
                    .unwrap_or_default()
            })
        }
    };
    let click = move |event: web_sys::MouseEvent| {
        event.prevent_default();
        let _ = select.call1(&JsValue::NULL, &JsValue::from_str(&id));
    };
    view! {
        <a href=href aria-current=current class=LINK on:click=click>{label}</a>
    }
}
