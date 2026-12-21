use leptos::prelude::*;
use serde::Deserialize;

const MARK: &str = r##"<rect width="120" height="120" rx="32" fill="var(--v2-background-bg-accent, #3b5cf6)"></rect><path d="M58 28H44a18 18 0 0 0-18 18v24a18 18 0 0 0 18 18h14V79.5H47a8.5 8.5 0 0 1 0-17H58V53.5H51a8.5 8.5 0 0 1 0-17H58z" fill="#ffffff"></path><path d="M64 34h12a18 18 0 0 1 18 18v22a18 18 0 0 1-18 18H64V75H47a4 4 0 0 1 0-8H64V49H51a4 4 0 0 1 0-8H64z" fill="#ffffff" opacity=".6"></path>"##;

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub(crate) struct Logo {
    kind: String,
    href: String,
    letter: String,
    color: String,
}

pub(crate) fn logo(value: &Logo, size: &str) -> AnyView {
    match value.kind.as_str() {
        "tenon" => view! {
            <svg data-component="logo-mark" class=format!("{size} shrink-0") viewBox="0 0 120 120" fill="none" xmlns="http://www.w3.org/2000/svg" inner_html=MARK></svg>
        }
        .into_any(),
        "provider" => {
            let inner = format!(r#"<use href="{}"></use>"#, value.href.replace('&', "&amp;").replace('"', "&quot;"));
            let class = format!("{size} shrink-0 text-v2-icon-icon-base");
            if value.color.is_empty() {
                view! { <svg data-component="provider-icon" aria-hidden="true" class=class inner_html=inner></svg> }.into_any()
            } else {
                view! { <svg data-component="provider-icon" aria-hidden="true" class=class style:color=value.color.clone() inner_html=inner></svg> }.into_any()
            }
        }
        "brand" => view! {
            <img src=value.href.clone() alt="" aria-hidden="true" class=format!("{size} shrink-0 rounded-[4px] object-contain") />
        }
        .into_any(),
        _ => view! {
            <span aria-hidden="true" class=format!("{size} flex shrink-0 items-center justify-center rounded-[5px] bg-v2-background-bg-layer-02 text-[10px] leading-none text-v2-text-text-muted [font-weight:600]")>
                {value.letter.clone()}
            </span>
        }
        .into_any(),
    }
}
