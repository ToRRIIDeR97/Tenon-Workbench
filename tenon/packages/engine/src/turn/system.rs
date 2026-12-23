use super::{has_any, Model};
use crate::collate::compare_str;

const META: &str = include_str!("prompts/meta.txt");

pub fn for_model(model: &Model) -> String {
    let id = model.api.id.as_str();
    if id.contains("muse") {
        let glimmer = id.contains("muse-glimmer");
        let name = if glimmer {
            "Muse Glimmer"
        } else {
            "Muse Spark"
        };
        return META.replace("{{MODEL_NAME}}", name);
    }
    let lower = id.to_lowercase();
    let kimi = ["kimi-for-coding", "moonshotai", "moonshotai-cn"];
    let prompt = if has_any(id, &["gpt-4", "o1", "o3"]) {
        include_str!("prompts/beast.txt")
    } else if id.contains("gpt") && id.contains("codex") {
        include_str!("prompts/codex.txt")
    } else if id.contains("gpt") {
        include_str!("prompts/gpt.txt")
    } else if id.contains("gemini-") {
        include_str!("prompts/gemini.txt")
    } else if id.contains("claude") {
        include_str!("prompts/anthropic.txt")
    } else if lower.contains("trinity") {
        include_str!("prompts/trinity.txt")
    } else if lower.contains("kimi") || kimi.contains(&model.provider_id.as_str()) {
        include_str!("prompts/kimi.txt")
    } else {
        include_str!("prompts/default.txt")
    };
    prompt.to_owned()
}

pub struct Place<'a> {
    pub directory: &'a str,
    pub worktree: &'a str,
    pub git: bool,
    pub platform: &'a str,
    pub today: &'a str,
}

pub struct Reference {
    pub name: String,
    pub path: String,
    pub description: Option<String>,
}

pub fn environment(model: &Model, place: &Place, references: &[Reference]) -> Vec<String> {
    let Place {
        directory,
        worktree,
        platform,
        today,
        ..
    } = place;
    let (id, provider) = (&model.api.id, &model.provider_id);
    let git = if place.git { "yes" } else { "no" };
    let mut out = vec![
        format!(
            "You are powered by the model named {id}. The exact model ID is {provider}/{id}\n\
             Here is some useful information about the environment you are running in:\n\
             <env>\n\
             \x20 Working directory: {directory}\n\
             \x20 Workspace root folder: {worktree}\n\
             \x20 Is directory a git repo: {git}\n\
             \x20 Platform: {platform}\n\
             \x20 Today's date: {today}\n\
             </env>"
        ),
        crate::context::chat_display(crate::context::Asking::QuestionTool),
    ];
    let mut described: Vec<(&Reference, &String)> = references
        .iter()
        .filter_map(|reference| Some((reference, reference.description.as_ref()?)))
        .collect();
    if described.is_empty() {
        return out;
    }
    described.sort_by(|(left, _), (right, _)| compare_str(&left.name, &right.name));
    let listed = described.iter().map(|(reference, description)| {
        format!(
            "  <reference>\n    <name>{}</name>\n    <path>{}</path>\n    <description>{description}</description>\n  </reference>\n",
            reference.name, reference.path
        )
    });
    out.push(format!(
        "Project references provide additional directories that can be accessed when relevant.\n\
         <available_references>\n{}</available_references>",
        listed.collect::<String>()
    ));
    out
}

pub fn skills(list: &str) -> String {
    format!(
        "Skills provide specialized instructions and workflows for specific tasks.\n\
         Use the skill tool to load a skill when a task matches its description.\n{list}"
    )
}

pub fn mcp<'a>(servers: impl Iterator<Item = (&'a str, &'a str)>) -> Option<String> {
    let mut lines = Vec::new();
    for (name, instructions) in servers {
        lines.push(format!("  <server name=\"{name}\">"));
        lines.extend(instructions.split('\n').map(|line| format!("    {line}")));
        lines.push("  </server>".to_owned());
    }
    (!lines.is_empty()).then(|| {
        format!(
            "<mcp_instructions>\n{}\n</mcp_instructions>",
            lines.join("\n")
        )
    })
}

pub fn joined(prompt: &str, parts: &[&str], from_user: Option<&str>) -> String {
    let all = [prompt]
        .into_iter()
        .chain(parts.iter().copied())
        .chain(from_user);
    let filled: Vec<&str> = all.filter(|part| !part.is_empty()).collect();
    filled.join("\n")
}
