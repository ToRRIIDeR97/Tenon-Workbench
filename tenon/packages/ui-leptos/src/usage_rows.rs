use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const HEAD: &str = "-mx-2.5 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-[10px] px-2.5 py-2 transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover motion-reduce:transition-none";
const OPEN: &str = "min-w-0 rounded-[6px] text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-v2-border-border-focus";
const BADGE: &str = "shrink-0 rounded-full bg-v2-background-bg-layer-02 px-2 py-0.5 type-meta text-v2-text-text-muted";
const TOGGLE: &str = "grid size-7 place-items-center rounded-full text-v2-icon-icon-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:outline-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none";
const CHEVRON: &str =
    "transition-transform duration-medium ease-emphasized-decelerate motion-reduce:transition-none";
const PANEL: &str = "grid transition-[grid-template-rows] duration-medium ease-emphasized-decelerate motion-reduce:transition-none";
const SUB: &str = "grid grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-2 py-1 pr-2.5";
const BRANCH: &str = "h-5 w-3 -translate-y-2 rounded-bl-[6px]";
const BRANCH_LINE: &str = "border-b border-l border-v2-border-border-strong";
const LABEL: &str = "text-v2-text-text-base [font-weight:600]";
const LINK: &str = "rounded-[4px] text-v2-text-text-base [font-weight:600] hover:underline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus";
const NOTE: &str = "py-1 pl-6 type-meta text-v2-text-text-faint";

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Sub {
    label: String,
    detail: String,
    source: String,
    value: String,
    session: String,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
struct Row {
    id: String,
    title: String,
    tip: String,
    badge: String,
    meta: String,
    total: String,
    toggle: String,
    open: bool,
    main: Sub,
    subs: Vec<Sub>,
    more: String,
    unreported: String,
}

type State = RwSignal<Vec<Row>, LocalStorage>;

#[wasm_bindgen]
pub struct UsageThreadRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl UsageThreadRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        rows: JsValue,
        open: Function,
        toggle: Function,
    ) -> Result<UsageThreadRows, JsError> {
        let rows: Vec<Row> = serde_wasm_bindgen::from_value(rows)?;
        let state = RwSignal::new_local(rows);
        let handle = mount_to(parent, move || list(state, open, toggle));
        Ok(UsageThreadRows {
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

fn call(function: &Function, value: &str) {
    let _ = function.call1(&JsValue::NULL, &JsValue::from_str(value));
}

fn list(state: State, open: Function, toggle: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|rows| rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| item(state, id, open.clone(), toggle.clone())
        />
    }
}

fn item(state: State, id: String, open: Function, toggle: Function) -> impl IntoView {
    let row = Memo::new(move |_| {
        state.with(|rows| {
            rows.iter()
                .find(|row| row.id == id)
                .cloned()
                .unwrap_or_default()
        })
    });
    let expanded = move || row.with(|row| row.open);
    let main = Memo::new(move |_| row.with(|row| row.main.clone()));
    let subs = Memo::new(move |_| row.with(|row| row.subs.clone()));
    let open_thread = open.clone();
    let click = move |_| call(&open_thread, &row.with_untracked(|row| row.id.clone()));
    let badge = move || {
        row.with(|row| {
            let text = row.badge.clone();
            (!text.is_empty()).then(|| view! { <span class=BADGE>{text}</span> })
        })
    };
    let chevron = move || {
        if expanded() {
            format!("{CHEVRON} rotate-180")
        } else {
            format!("{CHEVRON} ")
        }
    };
    let switch = move || {
        row.with(|value| {
            let label = value.toggle.clone();
            (!label.is_empty()).then(|| {
                let toggle = toggle.clone();
                let click = move |_| call(&toggle, &row.with_untracked(|row| row.id.clone()));
                view! {
                    <button
                        type="button"
                        class=TOGGLE
                        aria-expanded=move || if expanded() { "true" } else { "false" }
                        aria-label=label
                        on:click=click
                    >
                        <svg class=chevron data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" inner_html=r##"<use href="#tenon-v2-icon-chevron-down"></use>"##></svg>
                    </button>
                }
            })
        })
    };
    let children = move || {
        let open = open.clone();
        subs.get()
            .into_iter()
            .map(|sub| line(sub, true, open.clone()))
            .collect_view()
    };
    let note = move |text: String| (!text.is_empty()).then(|| view! { <li class=NOTE>{text}</li> });
    view! {
        <li class="flex flex-col">
            <div class=HEAD>
                <button type="button" class=OPEN title=move || row.with(|row| row.tip.clone()) on:click=click>
                    <span class="flex min-w-0 items-center gap-2">
                        <span class="truncate type-row-title text-v2-text-text-base">{move || row.with(|row| row.title.clone())}</span>
                        {badge}
                    </span>
                    <span class="block truncate type-meta text-v2-text-text-muted">{move || row.with(|row| row.meta.clone())}</span>
                </button>
                <div class="flex items-center gap-1">
                    <span class="type-row-title text-v2-text-text-base tabular-nums">{move || row.with(|row| row.total.clone())}</span>
                    {switch}
                </div>
            </div>
            <div
                class=PANEL
                style=move || if expanded() { "grid-template-rows: 1fr;" } else { "grid-template-rows: 0fr;" }
                inert=move || (!expanded()).then_some("")
            >
                <div class="overflow-hidden">
                    <ul class="flex flex-col gap-0.5 pt-0.5 pb-2 pl-3">
                        {move || line(main.get(), false, Function::new_no_args(""))}
                        {children}
                        {move || note(row.with(|row| row.more.clone()))}
                        {move || note(row.with(|row| row.unreported.clone()))}
                    </ul>
                </div>
            </div>
        </li>
    }
}

fn line(sub: Sub, branch: bool, open: Function) -> impl IntoView {
    let label = if sub.session.is_empty() {
        view! { <span class=LABEL>{sub.label}</span> }.into_any()
    } else {
        let session = sub.session;
        view! {
            <button type="button" class=LINK on:click=move |_| call(&open, &session)>
                {sub.label}
            </button>
        }
        .into_any()
    };
    let detail = (!sub.detail.is_empty())
        .then(|| view! { <span class="text-v2-text-text-muted">" "{sub.detail}</span> });
    let source = (!sub.source.is_empty())
        .then(|| view! { <p class="truncate type-meta text-v2-text-text-faint">{sub.source}</p> });
    let mark = if branch {
        format!("{BRANCH} {BRANCH_LINE}")
    } else {
        BRANCH.to_string()
    };
    view! {
        <li class=SUB>
            <span class=mark aria-hidden="true"></span>
            <div class="min-w-0">
                <p class="truncate type-meta">{label}{detail}</p>
                {source}
            </div>
            <span class="type-meta text-v2-text-text-base tabular-nums">{sub.value}</span>
        </li>
    }
}
