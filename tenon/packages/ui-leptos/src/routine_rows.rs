use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use leptos::tachys::html::attribute::custom::{custom_attribute, CustomAttr};
use serde::Deserialize;
use std::any::Any;
use std::sync::atomic::{AtomicUsize, Ordering};
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use web_sys::{HtmlElement, HtmlInputElement};

const MUTED: &str = "px-3 py-2 type-meta text-v2-text-text-muted";
const HIDDEN: &str = "border: 0px; clip: rect(0px, 0px, 0px, 0px); clip-path: inset(50%); height: 1px; margin: 0px -1px -1px 0px; overflow: hidden; padding: 0px; position: absolute; width: 1px; white-space: nowrap;";

static NEXT: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
struct Routine {
    id: String,
    name: String,
    href: String,
    off: Option<String>,
    unsupported: Option<String>,
    approval: Option<String>,
    review: String,
    denied: Option<String>,
    schedule: String,
    last: String,
    status: Option<String>,
    critical: bool,
    next: String,
    toggle_label: String,
    enabled: bool,
    toggling: bool,
    action: String,
    variant: String,
    busy: bool,
}

type State = RwSignal<Vec<Routine>, LocalStorage>;

#[wasm_bindgen]
pub struct RoutineRows {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl RoutineRows {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        routines: JsValue,
        toggle: Function,
        act: Function,
    ) -> Result<RoutineRows, JsError> {
        let routines: Vec<Routine> = serde_wasm_bindgen::from_value(routines)?;
        let state = RwSignal::new_local(routines);
        let handle = mount_to(parent, move || list(state, toggle, act));
        Ok(RoutineRows {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, routines: JsValue) -> Result<(), JsError> {
        self.state.set(serde_wasm_bindgen::from_value(routines)?);
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn list(state: State, toggle: Function, act: Function) -> impl IntoView {
    view! {
        <For
            each=move || state.with(|routines| routines.iter().map(|routine| routine.id.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |id| row(state, id, toggle.clone(), act.clone())
        />
    }
}

fn link<V: AddAnyAttr>(anchor: V) -> V::Output<CustomAttr<&'static str, &'static str>> {
    anchor.add_any_attr(custom_attribute("link", ""))
}

fn flag(value: bool) -> Option<&'static str> {
    value.then_some("")
}

fn row(state: State, id: String, toggle: Function, act: Function) -> impl IntoView {
    let routine = {
        let id = id.clone();
        Memo::new(move |_| {
            state.with(|routines| {
                routines
                    .iter()
                    .find(|routine| routine.id == id)
                    .cloned()
                    .unwrap_or_default()
            })
        })
    };
    let field = move |pick: fn(&Routine) -> String| move || routine.with(pick);
    let checked = Memo::new(move |_| routine.with(|routine| routine.enabled));
    let disabled = Memo::new(move |_| routine.with(|routine| routine.toggling));
    let control = format!("switch-tenon-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let change = {
        let id = id.clone();
        move |event: web_sys::Event| {
            let Some(input) = event
                .target()
                .and_then(|target| target.dyn_into::<HtmlInputElement>().ok())
            else {
                return;
            };
            let _ = toggle.call2(
                &JsValue::NULL,
                &JsValue::from_str(&id),
                &JsValue::from_bool(input.checked()),
            );
            input.set_checked(checked.get_untracked());
        }
    };
    let click = {
        let id = id.clone();
        move |_| {
            let _ = act.call1(&JsValue::NULL, &JsValue::from_str(&id));
        }
    };
    view! {
        <tr class="text-v2-text-text-base" data-routine=id>
            <td class="px-3 py-2">
                {link(view! {
                    <a href=field(|routine| routine.href.clone()) class="type-row-title hover:underline inactive">
                        {field(|routine| routine.name.clone())}
                    </a>
                })}
                {move || routine.with(|routine| routine.off.clone()).map(|text| view! {
                    <span class="ml-2 type-caption text-v2-text-text-muted">{text}</span>
                })}
                {move || routine.with(|routine| routine.unsupported.clone()).map(|text| view! {
                    <span class="block type-meta text-v2-text-text-muted">{text}</span>
                })}
                {move || routine.with(|routine| routine.approval.clone().map(|badge| (badge, routine.review.clone(), routine.href.clone()))).map(|(badge, review, href)| view! {
                    <span class="mt-1 flex flex-wrap items-center gap-2">
                        <span class="rounded-full bg-v2-state-bg-warning px-2 py-0.5 type-caption text-v2-state-fg-warning">{badge}</span>
                        {link(view! {
                            <a href=href class="type-meta text-v2-text-text-muted underline hover:text-v2-text-text-base inactive">{review}</a>
                        })}
                    </span>
                })}
                {move || routine.with(|routine| routine.denied.clone()).map(|text| view! {
                    <span class="block type-meta text-v2-text-text-muted">{text}</span>
                })}
            </td>
            <td class="px-3 py-2 font-mono type-meta text-v2-text-text-muted">{field(|routine| routine.schedule.clone())}</td>
            <td class=MUTED>
                {field(|routine| routine.last.clone())}
                {move || routine.with(|routine| routine.status.clone().map(|text| (text, routine.critical))).map(|(text, critical)| view! {
                    <span class=if critical { "ml-2 text-v2-text-text-critical" } else { "ml-2" }>{text}</span>
                })}
            </td>
            <td class=MUTED>{field(|routine| routine.next.clone())}</td>
            <td class="px-3 py-2">
                <div class="flex items-center justify-end gap-3">
                    <div role="group" id=control.clone() data-checked=move || flag(checked.get()) data-disabled=move || flag(disabled.get()) data-component="switch" data-size="small">
                        <input
                            type="checkbox"
                            role="switch"
                            id=format!("{control}-input")
                            name=control.clone()
                            value="on"
                            aria-checked=move || if checked.get() { "true" } else { "false" }
                            data-checked=move || flag(checked.get())
                            data-slot="switch-input"
                            aria-labelledby=format!("{control}-label")
                            style=HIDDEN
                            prop:checked=move || checked.get()
                            disabled=move || disabled.get()
                            aria-disabled=move || disabled.get().then_some("true")
                            data-disabled=move || flag(disabled.get())
                            on:change=change
                        />
                        <label for=format!("{control}-input") id=format!("{control}-label") data-checked=move || flag(checked.get()) data-slot="switch-label" class="sr-only" data-disabled=move || flag(disabled.get())>
                            {field(|routine| routine.toggle_label.clone())}
                        </label>
                        <div data-checked=move || flag(checked.get()) id=format!("{control}-control") data-slot="switch-control" data-disabled=move || flag(disabled.get())>
                            <div data-checked=move || flag(checked.get()) id=format!("{control}-thumb") data-slot="switch-thumb" data-disabled=move || flag(disabled.get())></div>
                        </div>
                    </div>
                    <button
                        type="button"
                        data-component="button-v2"
                        data-size="small"
                        data-variant=field(|routine| routine.variant.clone())
                        disabled=move || routine.with(|routine| routine.busy)
                        data-disabled=move || routine.with(|routine| flag(routine.busy))
                        on:click=click
                    >
                        {field(|routine| routine.action.clone())}
                    </button>
                </div>
            </td>
        </tr>
    }
}
