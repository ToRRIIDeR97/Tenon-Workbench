use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Task {
    title: String,
    due: Option<String>,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Event {
    title: String,
    meta: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Bar {
    title: String,
    status: Option<String>,
    left: String,
    width: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct View {
    kind: String,
    title: Option<String>,
    text: String,
    tasks: Vec<Task>,
    events: Vec<Event>,
    bars: Vec<Bar>,
    to: String,
    subject: String,
    labels: Labels,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Labels {
    tasks: String,
    to: String,
    subject: String,
    draft: String,
}

type State = RwSignal<View, LocalStorage>;

#[wasm_bindgen]
pub struct AgentWritePreview {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl AgentWritePreview {
    #[wasm_bindgen(constructor)]
    pub fn new(parent: HtmlElement, view: JsValue) -> Result<AgentWritePreview, JsError> {
        let view: View = serde_wasm_bindgen::from_value(view)?;
        let state = RwSignal::new_local(view);
        let handle = mount_to(parent, move || preview(state));
        Ok(AgentWritePreview {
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

fn text(state: State, pick: fn(&View) -> &String) -> impl Fn() -> String + Copy {
    move || state.with(|view| pick(view).clone())
}

fn preview(state: State) -> impl IntoView {
    let kind = Memo::new(move |_| state.with(|view| view.kind.clone()));
    move || match kind.get().as_str() {
        "note" => note(state).into_any(),
        "tasks" => tasks(state).into_any(),
        "calendar" => calendar(state).into_any(),
        "timeline" => timeline(state).into_any(),
        "email" => email(state).into_any(),
        _ => ().into_any(),
    }
}

fn note(state: State) -> impl IntoView {
    let title = move || {
        state.with(|view| {
            view.title
                .clone()
                .filter(|title| !title.is_empty())
                .map(|title| view! { <span class="font-[500] truncate">{title}</span> })
        })
    };
    view! {
        <div class="flex flex-col gap-1 min-w-0">
            {title}
            <p class="whitespace-pre-wrap break-words text-v2-text-text-muted line-clamp-6">{text(state, |view| &view.text)}</p>
        </div>
    }
}

fn tasks(state: State) -> impl IntoView {
    let rows = move || {
        state.with(|view| {
            view.tasks
                .iter()
                .map(|task| {
                    let due = task
                        .due
                        .clone()
                        .filter(|due| !due.is_empty())
                        .map(|due| view! { <span class="ml-auto shrink-0 text-v2-text-text-muted">{due}</span> });
                    view! {
                        <div data-slot="agent-write-task" class="flex items-center gap-2 min-w-0">
                            <span aria-hidden="true" class="size-3 shrink-0 rounded-[4px] border border-v2-border-border-muted"></span>
                            <span class="truncate">{task.title.clone()}</span>
                            {due}
                        </div>
                    }
                })
                .collect::<Vec<_>>()
        })
    };
    view! {
        <div role="group" class="flex flex-col gap-1" aria-label=text(state, |view| &view.labels.tasks)>
            {rows}
        </div>
    }
}

fn calendar(state: State) -> impl IntoView {
    let rows = move || {
        state.with(|view| {
            view.events
                .iter()
                .map(|event| {
                    view! {
                        <div data-slot="agent-write-event" class="flex flex-col rounded-[8px] border-l-2 border-v2-border-border-muted bg-v2-background-bg-layer-02 px-2.5 py-1.5">
                            <span class="truncate font-[500]">{event.title.clone()}</span>
                            <span class="text-v2-text-text-muted">{event.meta.clone()}</span>
                        </div>
                    }
                })
                .collect::<Vec<_>>()
        })
    };
    view! { <div class="flex flex-col gap-1.5">{rows}</div> }
}

fn timeline(state: State) -> impl IntoView {
    let rows = move || {
        state.with(|view| {
            view.bars
                .iter()
                .map(|bar| {
                    let fill = if bar.status.as_deref() == Some("done") {
                        "bg-v2-icon-icon-muted"
                    } else {
                        "bg-v2-border-border-muted"
                    };
                    view! {
                        <div data-slot="agent-write-bar" data-status=bar.status.clone() class="grid grid-cols-[minmax(0,40%)_1fr] gap-2 items-center">
                            <span class="truncate">{bar.title.clone()}</span>
                            <span class="relative h-2 rounded-full bg-v2-background-bg-layer-02">
                                <span class=format!("absolute inset-y-0 rounded-full {fill}") style:left=bar.left.clone() style:width=bar.width.clone()></span>
                            </span>
                        </div>
                    }
                })
                .collect::<Vec<_>>()
        })
    };
    view! { <div class="flex flex-col gap-1.5">{rows}</div> }
}

fn email(state: State) -> impl IntoView {
    view! {
        <div class="flex flex-col gap-1 min-w-0">
            <div class="flex gap-2 min-w-0">
                <span class="shrink-0 text-v2-text-text-muted">{text(state, |view| &view.labels.to)}</span>
                <span class="truncate">{text(state, |view| &view.to)}</span>
            </div>
            <div class="flex gap-2 min-w-0">
                <span class="shrink-0 text-v2-text-text-muted">{text(state, |view| &view.labels.subject)}</span>
                <span class="truncate font-[500]">{text(state, |view| &view.subject)}</span>
            </div>
            <p class="whitespace-pre-wrap break-words line-clamp-6">{text(state, |view| &view.text)}</p>
            <p class="text-[12px] leading-4 text-v2-text-text-muted">{text(state, |view| &view.labels.draft)}</p>
        </div>
    }
}
