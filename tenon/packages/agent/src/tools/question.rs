use serde_json::{json, Value};

use super::args::{decode, maybe, need, Field, Kind};
use super::{Host, Output, Result};

const OPTION: [Field; 2] = [need("label", Kind::Text), need("description", Kind::Text)];
const PROMPT: [Field; 4] = [
    need("question", Kind::Text),
    need("header", Kind::Text),
    need("options", Kind::List(&OPTION)),
    maybe("multiple", Kind::Flag),
];
const FIELDS: [Field; 1] = [need("questions", Kind::List(&PROMPT))];

pub async fn run<H: Host>(host: &H, args: Value) -> Result<Output> {
    let mut args = decode("question", args, &FIELDS)?;
    let questions = args.remove("questions").unwrap_or_default();
    let answers = host.question(questions.clone()).await?;
    let asked = questions.as_array().map_or(&[][..], Vec::as_slice);
    let answered: Vec<_> = asked
        .iter()
        .enumerate()
        .map(|(index, question)| {
            let answer = answers.get(index).filter(|answer| !answer.is_empty());
            let answer = answer.map_or("Unanswered".into(), |answer| answer.join(", "));
            format!(
                "\"{}\"=\"{answer}\"",
                question["question"].as_str().unwrap_or_default()
            )
        })
        .collect();
    let plural = if asked.len() > 1 { "s" } else { "" };
    Ok(Output {
        title: format!("Asked {} question{plural}", asked.len()),
        output: format!(
            "User has answered your questions: {}. You can now continue with the user's answers in mind.",
            answered.join(", ")
        ),
        metadata: json!({ "answers": answers }),
        attachments: Vec::new(),
    })
}
