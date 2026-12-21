use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const CARD: &str = "flex flex-col gap-3 rounded-[16px] px-4 py-3";
const PLAIN: &str = "bg-v2-background-bg-base shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]";
const CODE: &str = "font-mono text-[12px] leading-5 text-v2-text-text-base break-all";

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Row {
    id: String,
    kind: String,
    risky: bool,
    title: String,
    project: String,
    ago: String,
    summary: String,
    patterns: Vec<String>,
    more: String,
    question: Option<String>,
    busy: bool,
    failed: bool,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Labels {
    once: String,
    always: String,
    deny: String,
    open: String,
    failed: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct View {
    rows: Vec<Row>,
    labels: Labels,
}

type State = RwSignal<View, LocalStorage>;

#[derive(Clone)]
struct Actions {
    answer: Function,
    open: Function,
    more: Function,
}

#[wasm_bindgen]
pub struct ApprovalQueueRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl ApprovalQueueRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        view: JsValue,
        answer: Function,
        open: Function,
        more: Function,
    ) -> Result<ApprovalQueueRows, JsError> {
        let view: View = serde_wasm_bindgen::from_value(view)?;
        let state = RwSignal::new_local(view);
        let actions = Actions { answer, open, more };
        let handle = mount_to(parent, move || list(state, actions));
        Ok(ApprovalQueueRows {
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

fn call(function: &Function, args: &[&str]) {
    let values: Vec<JsValue> = args.iter().map(|arg| JsValue::from_str(arg)).collect();
    let _ = match values.as_slice() {
        [first] => function.call1(&JsValue::NULL, first),
        [first, second] => function.call2(&JsValue::NULL, first, second),
        _ => Ok(JsValue::UNDEFINED),
    };
}

fn list(state: State, actions: Actions) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|view| view.rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| card(state, id, actions.clone())
        />
    }
}

fn label(state: State, pick: fn(&Labels) -> &String) -> impl Fn() -> String + Copy {
    move || state.with(|view| pick(&view.labels).clone())
}

fn card(state: State, id: String, actions: Actions) -> impl IntoView {
    let key = id.clone();
    let row = Memo::new(move |_| {
        state.with(|view| {
            view.rows
                .iter()
                .find(|row| row.id == key)
                .cloned()
                .unwrap_or_default()
        })
    });
    let risky = move || row.with(|value| value.risky);
    let permission = move || row.with(|value| value.kind == "permission");
    let busy = move || row.with(|value| value.busy);
    let disabled = move || busy().then_some("");
    let reply = move |answer: &'static str| {
        let function = actions.answer.clone();
        let id = id.clone();
        move |_| call(&function, &[&id, answer])
    };
    let summary = move || {
        row.with(|value| {
            (!value.summary.is_empty()).then(|| {
                let text = value.summary.clone();
                view! { <p class="type-body-compact text-v2-text-text-base">{text}</p> }
            })
        })
    };
    let more_action = actions.more.clone();
    let patterns = move || {
        row.with(|value| {
            (!value.patterns.is_empty()).then(|| {
                let codes = value
                    .patterns
                    .iter()
                    .map(|pattern| view! { <code class=CODE>{pattern.clone()}</code> })
                    .collect::<Vec<_>>();
                let more = (!value.more.is_empty()).then(|| {
                    let text = value.more.clone();
                    let function = more_action.clone();
                    let id = value.id.clone();
                    view! {
                        <button
                            type="button"
                            class="self-start text-[12px] leading-5 text-v2-text-text-muted hover:text-v2-text-text-base"
                            on:click=move |_| call(&function, &[&id])
                        >
                            {text}
                        </button>
                    }
                });
                view! {
                    <div class="flex max-h-40 flex-col gap-0.5 overflow-y-auto rounded-[12px] bg-v2-background-bg-layer-01 px-3 py-2">
                        {codes}
                        {more}
                    </div>
                }
            })
        })
    };
    let question = move || {
        row.with(|value| {
            value.question.clone().map(|text| {
                view! { <p class="line-clamp-3 whitespace-pre-wrap type-body-compact text-v2-text-text-base">{text}</p> }
            })
        })
    };
    let once = reply("once");
    let always = reply("always");
    let deny = reply("reject");
    let answers = move || {
        permission().then(|| {
            let always = always.clone();
            view! {
                <button type="button" data-component="button-v2" data-size="small" data-variant="contrast" data-action="queue-allow-once" disabled=disabled data-disabled=disabled on:click=once.clone()>
                    {label(state, |labels| &labels.once)}
                </button>
                {move || (!risky()).then(|| view! {
                    <button type="button" data-component="button-v2" data-size="small" data-variant="outline" data-action="queue-allow-always" disabled=disabled data-disabled=disabled on:click=always.clone()>
                        {label(state, |labels| &labels.always)}
                    </button>
                })}
                <button type="button" data-component="button-v2" data-size="small" data-variant="outline" data-action="queue-deny" disabled=disabled data-disabled=disabled on:click=deny.clone()>
                    {label(state, |labels| &labels.deny)}
                </button>
            }
        })
    };
    let open = actions.open.clone();
    let open_id = row.with_untracked(|value| value.id.clone());
    let failed = move || {
        row.with(|value| value.failed).then(|| {
            view! { <p role="alert" class="type-meta text-v2-text-text-critical">{label(state, |labels| &labels.failed)}</p> }
        })
    };
    view! {
        <li
            data-request=move || row.with(|value| value.id.clone())
            data-kind=move || row.with(|value| value.kind.clone())
            data-risky=move || risky().then_some("")
            class=move || format!("{CARD} {}", if risky() { "bg-v2-state-bg-warning" } else { PLAIN })
        >
            <div class="flex min-w-0 flex-col gap-0.5">
                <h3 class=move || format!("min-w-0 truncate type-row-title {}", if risky() { "text-v2-state-fg-warning" } else { "text-v2-text-text-base" })>
                    {move || row.with(|value| value.title.clone())}
                </h3>
                <p class="flex min-w-0 items-center gap-2 type-meta text-v2-text-text-muted">
                    <span class="min-w-0 truncate">{move || row.with(|value| value.project.clone())}</span>
                    <span class="shrink-0">{move || row.with(|value| value.ago.clone())}</span>
                </p>
            </div>
            {summary}
            {patterns}
            {question}
            <div class="flex flex-wrap items-center gap-2">
                {answers}
                <button
                    type="button"
                    data-component="button-v2"
                    data-size="small"
                    data-variant=move || if permission() { "ghost" } else { "contrast" }
                    data-action="queue-open"
                    on:click=move |_| call(&open, &[&open_id])
                >
                    {label(state, |labels| &labels.open)}
                </button>
            </div>
            {failed}
        </li>
    }
}
