use js_sys::Function;
use leptos::mount::mount_to;
use leptos::prelude::*;
use serde::Deserialize;
use std::any::Any;
use wasm_bindgen::prelude::*;
use web_sys::HtmlElement;

const TILE: &str = "flex h-[72px] w-full flex-col gap-1 rounded-[12px] p-2.5 text-left transition-colors duration-short ease-standard motion-reduce:transition-none";
const PAGE: &str = "bg-v2-background-bg-base shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)] hover:bg-v2-background-bg-layer-02";
const NEW: &str = "items-center justify-center type-control text-v2-text-text-muted shadow-[inset_0_0_0_1px_var(--v2-border-border-base)] hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base disabled:opacity-50";

#[derive(Clone, Default, Deserialize)]
#[serde(default)]
struct Tile {
    path: String,
    title: String,
    href: String,
    date: String,
}

#[derive(Clone, Default)]
struct View {
    tiles: Vec<Tile>,
    label: String,
    creating: bool,
}

type State = RwSignal<View, LocalStorage>;

#[wasm_bindgen]
pub struct PageTiles {
    state: State,
    handle: Option<Box<dyn Any>>,
}

#[wasm_bindgen]
impl PageTiles {
    #[wasm_bindgen(constructor)]
    pub fn new(
        parent: HtmlElement,
        tiles: JsValue,
        label: String,
        creating: bool,
        open: Function,
        create: Function,
    ) -> Result<PageTiles, JsError> {
        let tiles: Vec<Tile> = serde_wasm_bindgen::from_value(tiles)?;
        let state = RwSignal::new_local(View {
            tiles,
            label,
            creating,
        });
        let handle = mount_to(parent, move || grid(state, open, create));
        Ok(PageTiles {
            state,
            handle: Some(Box::new(handle)),
        })
    }

    pub fn update(&self, tiles: JsValue, label: String, creating: bool) -> Result<(), JsError> {
        let tiles: Vec<Tile> = serde_wasm_bindgen::from_value(tiles)?;
        self.state.set(View {
            tiles,
            label,
            creating,
        });
        Ok(())
    }

    pub fn unmount(&mut self) {
        self.handle.take();
    }
}

fn grid(state: State, open: Function, create: Function) -> impl IntoView {
    let click = move |_| {
        let _ = create.call0(&JsValue::NULL);
    };
    view! {
        <For
            each=move || state.with(|view| view.tiles.iter().map(|tile| tile.path.clone()).collect::<Vec<_>>())
            key=String::clone
            children=move |path| tile(state, path, open.clone())
        />
        <li class="min-w-0">
            <button
                type="button"
                data-action="project-new-page"
                disabled=move || state.with(|view| view.creating)
                class=format!("{TILE} {NEW}")
                on:click=click
            >
                <svg data-slot="icon-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                    <use href="#tenon-v2-icon-plus"></use>
                </svg>
                {move || state.with(|view| view.label.clone())}
            </button>
        </li>
    }
}

fn tile(state: State, path: String, open: Function) -> impl IntoView {
    let cell = {
        let path = path.clone();
        move |pick: fn(&Tile) -> String| {
            let path = path.clone();
            move || {
                state.with(|view| {
                    view.tiles
                        .iter()
                        .find(|tile| tile.path == path)
                        .map(pick)
                        .unwrap_or_default()
                })
            }
        }
    };
    let date = cell(|tile| tile.date.clone());
    let click = move |event: web_sys::MouseEvent| {
        if event.button() != 0 || event.meta_key() || event.ctrl_key() || event.shift_key() {
            return;
        }
        event.prevent_default();
        let _ = open.call1(&JsValue::NULL, &JsValue::from_str(&path));
    };
    view! {
        <li class="min-w-0">
            <a href=cell(|tile| tile.href.clone()) class=format!("{TILE} {PAGE}") on:click=click>
                <span class="line-clamp-2 break-words type-row-title text-v2-text-text-base" title=cell(|tile| tile.title.clone())>
                    {cell(|tile| tile.title.clone())}
                </span>
                {move || {
                    let text = date();
                    (!text.is_empty()).then(|| view! {
                        <span class="mt-auto type-caption tabular-nums text-v2-text-text-muted">{text}</span>
                    })
                }}
            </a>
        </li>
    }
}
