use crate::Translate;
use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const ROW: &str = "flex w-full min-w-0 items-center gap-3 rounded-[8px] px-3 py-2 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none";

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct Session {
    id: String,
    title: String,
    project: String,
    approvals: f64,
    enter: bool,
    when: Option<String>,
}

type State = RwSignal<(Vec<Session>, Translate), LocalStorage>;

#[wasm_bindgen]
pub struct SessionRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl SessionRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        resume: bool,
        rows: JsValue,
        translate: Function,
        open: Function,
    ) -> Result<SessionRows, JsError> {
        let rows: Vec<Session> = serde_wasm_bindgen::from_value(rows)?;
        let state = RwSignal::new_local((rows, Translate(translate)));
        let handle = mount_to(parent, move || list(state, resume, open));
        Ok(SessionRows {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, rows: JsValue, translate: Function) -> Result<(), JsError> {
        let rows: Vec<Session> = serde_wasm_bindgen::from_value(rows)?;
        self.state.set((rows, Translate(translate)));
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn list(state: State, resume: bool, open: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|(rows, _)| rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| item(state, resume, id, open.clone())
        />
    }
}

fn read<T: Default>(state: State, id: &str, pick: impl Fn(&Session, &Translate) -> T) -> T {
    state.with(|(rows, translate)| {
        rows.iter()
            .find(|row| row.id == id)
            .map(|row| pick(row, translate))
            .unwrap_or_default()
    })
}

fn item(state: State, resume: bool, id: String, open: Function) -> impl IntoView {
    let enter = state.with_untracked(|(rows, _)| rows.iter().any(|row| row.id == id && row.enter));
    let cell = {
        let id = id.clone();
        move |pick: fn(&Session) -> String| {
            let id = id.clone();
            move || read(state, &id, |row, _| pick(row))
        }
    };
    let badge = {
        let id = id.clone();
        move || {
            read(state, &id, |row, translate| {
                (row.approvals > 0.0).then(|| {
                    translate.text(
                        "secondBrain.activity.approvals",
                        &[("count", &crate::number(row.approvals))],
                    )
                })
            })
            .map(|badge| view! {
                <span class="shrink-0 rounded-full bg-v2-state-bg-warning px-2 py-0.5 type-caption text-v2-state-fg-warning">{badge}</span>
            })
        }
    };
    let click = move |_| {
        let _ = open.call1(&JsValue::NULL, &JsValue::from_str(&id));
    };
    let title = view! { <span class="min-w-0 flex-1 truncate type-row-title text-v2-text-text-base">{cell(|row| row.title.clone())}</span> };
    let project = view! { <span class="max-w-40 shrink-0 truncate type-meta text-v2-text-text-muted">{cell(|row| row.project.clone())}</span> };
    if resume {
        view! {
            <li>
                <button type="button" class=ROW on:click=click>
                    {title}
                    {project}
                    <span class="shrink-0 type-meta text-v2-text-text-muted">{cell(|row| row.when.clone().unwrap_or_default())}</span>
                </button>
            </li>
        }
        .into_any()
    } else {
        view! {
            <li class=enter.then_some("animate-enter")>
                <button type="button" class=ROW on:click=click>
                    <span class="size-2 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse"></span>
                    {title}
                    {badge}
                    {project}
                </button>
            </li>
        }
        .into_any()
    }
}
