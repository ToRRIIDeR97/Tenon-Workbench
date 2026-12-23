use serde::Deserialize;
use tenon_agent::html::{to_markdown, to_text};

#[derive(Deserialize)]
struct Case {
    html: String,
    text: String,
    markdown: Option<String>,
}

fn check(source: &str) -> usize {
    let mut wrong = 0;
    for line in source.lines() {
        let case: Case = serde_json::from_str(line).unwrap();
        for (kind, found, expected) in [
            ("text", Some(to_text(&case.html)), Some(case.text)),
            ("markdown", to_markdown(&case.html).ok(), case.markdown),
        ] {
            if found != expected {
                wrong += 1;
                if wrong < 12 {
                    println!(
                        "{kind} {:?}\n  RUST {found:?}\n  TS   {expected:?}",
                        case.html
                    );
                }
            }
        }
    }
    wrong
}

#[test]
fn converts_pages_like_typescript() {
    assert_eq!(check(include_str!("fixtures/html-cases.jsonl")), 0);
}

#[test]
fn refuses_endlessly_nested_pages() {
    assert!(to_markdown(&"<div>".repeat(1900)).is_ok());
    assert!(to_markdown(&"<div>".repeat(200_000)).is_err());
    to_text(&("<a>".repeat(200_000) + &"</b>".repeat(200_000)));
}
