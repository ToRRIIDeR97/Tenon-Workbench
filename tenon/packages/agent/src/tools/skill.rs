use serde_json::{json, Value};
use tenon_engine::json::is_js_space;
use tenon_engine::search::list::list;

use super::args::{decode, need, text, Field, Kind};
use super::paths::{parent_of, resolve};
use super::{failed, Host, Output, Result};
use crate::permission::Ask;
use crate::skills::{Skills, BUILT_IN};

const FIELDS: &[Field] = &[need("name", Kind::Text)];
const MAX_FILES: usize = 10;

fn sample(folder: &str) -> String {
    let globs = ["!**/SKILL.md".to_owned(), "!**/.git/**".to_owned()];
    let files = list(folder, &globs, true, false, MAX_FILES);
    let files = files
        .iter()
        .map(|file| format!("<file>{}</file>", resolve(folder, file)));
    files.collect::<Vec<_>>().join("\n")
}

pub async fn run<H: Host>(host: &H, skills: &Skills, args: Value) -> Result<Output> {
    let args = decode("skill", args, FIELDS)?;
    let name = text(&args, "name");
    let skill = skills.find(name).or_else(failed)?;
    let ask = Ask {
        permission: "skill".into(),
        patterns: vec![name.into()],
        always: vec![name.into()],
        metadata: json!({}),
    };
    host.ask(ask).await?;
    let folder = parent_of(&skill.location);
    let files = if skill.location == BUILT_IN {
        String::new()
    } else {
        sample(&folder)
    };
    let output = format!(
        "<skill_content name=\"{name}\">\n# Skill: {name}\n\n{}\n\nBase directory for this skill: {folder}\nRelative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.\nNote: file list is sampled.\n\n<skill_files>\n{files}\n</skill_files>\n</skill_content>",
        skill.content.trim_matches(is_js_space),
    );
    Ok(Output {
        title: format!("Loaded skill: {name}"),
        output,
        metadata: json!({ "name": name, "dir": folder }),
        attachments: Vec::new(),
    })
}
