mod remote;

use std::path::Path;

use reqwest::Client;
use tenon_engine::collate::compare_str;
use tenon_engine::search::glob::{glob, Options};

use crate::instructions::folders;
use crate::markdown::{parse, Entry};
use crate::permission::{evaluate, Action, Rule};
use crate::tools::files;
use crate::tools::paths::{contains, from_directory, parent_of, resolve, Folder};

pub use remote::pull;

const CLAUDE_FOLDER: &str = ".claude";
const AGENTS_FOLDER: &str = ".agents";
const EXTERNAL_PATTERN: &str = "skills/**/SKILL.md";
const CONFIG_PATTERN: &str = "{skill,skills}/**/SKILL.md";
const ANY_PATTERN: &str = "**/SKILL.md";

pub const BUILT_IN: &str = "<built-in>";
const CUSTOMIZE_NAME: &str = "customize-tenon";
const CUSTOMIZE_DESCRIPTION: &str = include_str!("customize-tenon.txt");
const CUSTOMIZE_CONTENT: &str = include_str!("../../../core/src/plugin/skill/customize-tenon.md");

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Skill {
    pub name: String,
    pub description: Option<String>,
    pub location: String,
    pub content: String,
}

pub struct Lookup<'a> {
    pub folder: Folder<'a>,
    pub home: &'a str,
    pub cache: &'a Path,
    pub external: bool,
    pub claude: bool,
    pub untrusted: Option<&'a str>,
    pub config_folders: &'a [String],
    pub paths: &'a [String],
    pub urls: &'a [String],
}

#[derive(Debug, Default)]
pub struct Skills {
    pub list: Vec<Skill>,
    pub folders: Vec<String>,
    pub problems: Vec<String>,
}

fn scan(found: &mut Vec<String>, folder: &str, pattern: &str, dot: bool) {
    let options = Options { dot, follow: true };
    for file in glob(Path::new(folder), pattern, options) {
        let file = file.to_string_lossy().into_owned();
        if !found.contains(&file) {
            found.push(file);
        }
    }
}

fn read(path: &str) -> Result<Option<Skill>, String> {
    let bytes = files::read_bytes(path).map_err(|_| format!("Failed to parse skill {path}"))?;
    let document = parse(&String::from_utf8_lossy(&bytes))
        .map_err(|message| format!("{path}: Failed to parse YAML frontmatter: {message}"))?;
    let Entry::Text(name) = document.entry("name") else {
        return Ok(None);
    };
    let description = match document.entry("description") {
        Entry::Missing => None,
        Entry::Text(text) => Some(text),
        Entry::Other => return Ok(None),
    };
    Ok(Some(Skill {
        name,
        description,
        location: path.to_owned(),
        content: document.content,
    }))
}

impl Lookup<'_> {
    fn scan_external(&self, found: &mut Vec<String>) {
        let names = [self.claude.then_some(CLAUDE_FOLDER), Some(AGENTS_FOLDER)];
        let names = names.into_iter().flatten();
        for name in names.clone() {
            scan(found, &resolve(self.home, name), EXTERNAL_PATTERN, true);
        }
        for folder in folders(self.folder.directory, self.folder.worktree) {
            for name in names.clone() {
                let folder = resolve(&folder, name);
                if !self.untrusted.is_some_and(|root| contains(root, &folder)) {
                    scan(found, &folder, EXTERNAL_PATTERN, true);
                }
            }
        }
    }

    pub async fn files(&self, client: &Client) -> Vec<String> {
        let mut found = Vec::new();
        if self.external {
            self.scan_external(&mut found);
        }
        for folder in self.config_folders {
            scan(&mut found, folder, CONFIG_PATTERN, false);
        }
        for path in self.paths {
            let folder = match path.strip_prefix("~/") {
                Some(rest) => resolve(self.home, rest),
                None => from_directory(self.folder.directory, path),
            };
            scan(&mut found, &folder, ANY_PATTERN, false);
        }
        for url in self.urls {
            for folder in pull(client, self.cache, url).await {
                scan(&mut found, &folder, ANY_PATTERN, false);
            }
        }
        found
    }

    pub async fn load(&self, client: &Client) -> Skills {
        let mut skills = Skills::default();
        skills.add(Skill {
            name: CUSTOMIZE_NAME.into(),
            description: Some(CUSTOMIZE_DESCRIPTION.trim_end().into()),
            location: BUILT_IN.into(),
            content: CUSTOMIZE_CONTENT.into(),
        });
        for file in self.files(client).await {
            let folder = parent_of(&file);
            if !skills.folders.contains(&folder) {
                skills.folders.push(folder);
            }
            match read(&file) {
                Ok(skill) => skills.add_found(skill),
                Err(problem) => skills.problems.push(problem),
            }
        }
        skills
    }
}

impl Skills {
    fn add(&mut self, skill: Skill) {
        match self.list.iter_mut().find(|known| known.name == skill.name) {
            Some(known) => *known = skill,
            None => self.list.push(skill),
        }
    }

    fn add_found(&mut self, skill: Option<Skill>) {
        if let Some(skill) = skill {
            self.add(skill);
        }
    }

    pub fn find(&self, name: &str) -> Result<&Skill, String> {
        if let Some(skill) = self.list.iter().find(|skill| skill.name == name) {
            return Ok(skill);
        }
        let mut names: Vec<_> = self.list.iter().map(|skill| skill.name.as_str()).collect();
        names.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
        Err(format!(
            "Skill \"{name}\" not found. Available skills: {}",
            names.join(", ")
        ))
    }

    pub fn allowed(&self, rules: &[Rule]) -> Vec<&Skill> {
        let mut allowed: Vec<_> = self.list.iter().collect();
        allowed.retain(|skill| evaluate("skill", &skill.name, rules.iter()) != Action::Deny);
        allowed.sort_by(|left, right| compare_str(&left.name, &right.name));
        allowed
    }
}

fn escaped(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub fn describe(skills: &[&Skill], verbose: bool) -> String {
    let mut described: Vec<_> = skills
        .iter()
        .filter_map(|skill| Some((*skill, skill.description.as_deref()?)))
        .collect();
    if described.is_empty() {
        return "No skills are currently available.".into();
    }
    described.sort_by(|(left, _), (right, _)| compare_str(&left.name, &right.name));
    if !verbose {
        let lines = described
            .iter()
            .map(|(skill, description)| format!("\n- **{}**: {description}", skill.name));
        return format!("## Available Skills{}", lines.collect::<String>());
    }
    let blocks = described.iter().map(|(skill, description)| {
        format!(
            "  <skill>\n    <name>{}</name>\n    <description>{description}</description>\n    <location>{}</location>\n  </skill>\n",
            skill.name,
            escaped(&skill.location)
        )
    });
    format!(
        "<available_skills>\n{}</available_skills>",
        blocks.collect::<String>()
    )
}
