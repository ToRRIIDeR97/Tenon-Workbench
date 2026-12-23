use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use reqwest::Client;
use serde_json::Value;
use tenon_engine::context::instructions::{workspace_files, File};
use tenon_engine::search::glob::glob;

use crate::tools::files;
use crate::tools::paths::{parent_of, resolve, Folder};

const FETCH_TIMEOUT: Duration = Duration::from_secs(5);
const RETRIES: u32 = 2;
const RETRY_DELAY_MS: u64 = 200;
const TRANSIENT: [u16; 6] = [408, 429, 500, 502, 503, 504];

pub struct Lookup<'a> {
    pub folder: Folder<'a>,
    pub config: &'a str,
    pub home: &'a str,
    pub data: &'a Path,
    pub claude_files: bool,
    pub project_files: bool,
    pub configured: &'a [String],
}

fn exists(path: &str) -> bool {
    Path::new(path).exists()
}

fn is_url(text: &str) -> bool {
    text.starts_with("https://") || text.starts_with("http://")
}

fn folders<'a>(start: &str, stop: &'a str) -> impl Iterator<Item = String> + 'a {
    let mut next = Some(start.to_owned());
    std::iter::from_fn(move || {
        let current = next.take()?;
        let parent = parent_of(&current);
        if current != stop && parent != current {
            next = Some(parent);
        }
        Some(current)
    })
}

fn find_up(name: &str, start: &str, stop: &str) -> Vec<String> {
    let mut found = Vec::new();
    for folder in folders(start, stop) {
        let file = resolve(&folder, name);
        match Path::new(&file).try_exists() {
            Ok(true) => found.push(file),
            Ok(false) => {}
            Err(_) => return Vec::new(),
        }
    }
    found
}

async fn fetch(client: &Client, url: &str) -> String {
    let attempts = async {
        for attempt in 0..=RETRIES {
            if attempt > 0 {
                let delay = RETRY_DELAY_MS << (attempt - 1);
                let jitter = rand::random_range(0.8..1.2);
                tokio::time::sleep(Duration::from_millis(delay).mul_f64(jitter)).await;
            }
            match client.get(url).send().await {
                Ok(answer) if answer.status().is_success() => return Some(answer),
                Ok(answer) if !TRANSIENT.contains(&answer.status().as_u16()) => return None,
                _ => {}
            }
        }
        None
    };
    let Ok(Some(answer)) = tokio::time::timeout(FETCH_TIMEOUT, attempts).await else {
        return String::new();
    };
    let bytes = answer.bytes().await.unwrap_or_default();
    files::split_bom(&String::from_utf8_lossy(&bytes)).text
}

fn read(path: &str) -> Option<File> {
    let content = files::read(path).ok()?.text;
    (!content.is_empty()).then(|| File {
        path: path.to_owned(),
        content,
    })
}

impl Lookup<'_> {
    fn names(&self) -> &'static [&'static str] {
        if self.claude_files {
            &["AGENTS.md", "CLAUDE.md", "CONTEXT.md"]
        } else {
            &["AGENTS.md", "CONTEXT.md"]
        }
    }

    fn global_file(&self) -> Option<String> {
        let own = resolve(self.config, "AGENTS.md");
        let claude = resolve(self.home, ".claude/CLAUDE.md");
        let known = [Some(own), self.claude_files.then_some(claude)];
        known.into_iter().flatten().find(|file| exists(file))
    }

    fn project(&self) -> Vec<String> {
        if !self.project_files {
            return Vec::new();
        }
        let Folder {
            directory,
            worktree,
        } = self.folder;
        if let Some(found) = workspace_files(directory, self.data) {
            let found = found.iter().map(|file| file.to_string_lossy().into_owned());
            return found.collect();
        }
        let names = self.names().iter();
        let mut found = names.map(|name| find_up(name, directory, worktree));
        found.find(|files| !files.is_empty()).unwrap_or_default()
    }

    fn configured(&self, pattern: &str) -> Vec<String> {
        let pattern = pattern
            .strip_prefix("~/")
            .map_or_else(|| pattern.to_owned(), |rest| resolve(self.home, rest));
        let path = Path::new(&pattern);
        let found = if path.is_absolute() {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            glob(Path::new(&parent_of(&pattern)), &name, false)
        } else {
            let (start, stop) = if self.project_files {
                (self.folder.directory, self.folder.worktree)
            } else {
                (self.config, self.config)
            };
            let found =
                folders(start, stop).flat_map(|folder| glob(folder.as_ref(), &pattern, true));
            found.collect()
        };
        let found = found.iter().map(|file| file.to_string_lossy().into_owned());
        found.collect()
    }

    pub fn paths(&self) -> Vec<String> {
        let mut found: Vec<String> = self.global_file().into_iter().collect();
        found.extend(self.project());
        let configured = self.configured.iter().filter(|pattern| !is_url(pattern));
        found.extend(configured.flat_map(|pattern| self.configured(pattern)));
        let mut seen = HashSet::new();
        found.retain(|file| seen.insert(file.clone()));
        found
    }

    pub async fn system(&self, client: &Client) -> Vec<File> {
        let mut found: Vec<_> = self.paths().iter().filter_map(|file| read(file)).collect();
        let urls = self.configured.iter().filter(|pattern| is_url(pattern));
        let fetches: Vec<_> = urls
            .map(|url| {
                let (client, url) = (client.clone(), url.clone());
                tokio::spawn(async move {
                    File {
                        content: fetch(&client, &url).await,
                        path: url,
                    }
                })
            })
            .collect();
        for fetched in fetches {
            found.extend(fetched.await.ok().filter(|file| !file.content.is_empty()));
        }
        found
    }

    fn find(&self, folder: &str) -> Option<String> {
        let files = self.names().iter().map(|name| resolve(folder, name));
        files.into_iter().find(|file| exists(file))
    }
}

pub fn loaded(messages: &[Value]) -> HashSet<String> {
    let parts = messages
        .iter()
        .filter_map(|message| message["parts"].as_array())
        .flatten();
    let reads = parts.filter(|part| {
        let compacted = &part["state"]["time"]["compacted"];
        part["type"] == "tool"
            && part["tool"] == "read"
            && part["state"]["status"] == "completed"
            && !compacted.as_f64().is_some_and(|time| time != 0.0)
    });
    reads
        .filter_map(|part| part["state"]["metadata"]["loaded"].as_array())
        .flatten()
        .filter_map(|path| Some(path.as_str()?.to_owned()))
        .collect()
}

#[derive(Default)]
pub struct Nearby {
    claims: Mutex<HashMap<String, HashSet<String>>>,
}

impl Nearby {
    pub fn clear(&self, message_id: &str) {
        let mut claims = self.claims.lock().unwrap_or_else(PoisonError::into_inner);
        claims.remove(message_id);
    }

    pub fn resolve(
        &self,
        lookup: &Lookup,
        loaded: &HashSet<String>,
        file: &str,
        message_id: &str,
    ) -> Vec<File> {
        let system = lookup.paths();
        let root = resolve(lookup.folder.directory, "");
        let target = resolve(file, "");
        let mut found = Vec::new();
        let mut claims = self.claims.lock().unwrap_or_else(PoisonError::into_inner);
        let inside = folders(&parent_of(&target), &root);
        for folder in inside.take_while(|folder| folder.starts_with(&root) && *folder != root) {
            let Some(near) = lookup.find(&folder) else {
                continue;
            };
            if near == target || system.contains(&near) || loaded.contains(&near) {
                continue;
            }
            let claimed = claims.entry(message_id.to_owned()).or_default();
            if claimed.insert(near.clone()) {
                found.extend(read(&near));
            }
        }
        found
    }
}
