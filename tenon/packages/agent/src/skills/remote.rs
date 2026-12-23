use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use reqwest::{Client, Url};
use serde_json::Value;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::http::get;
use crate::ids;
use crate::tools::files;

const MAX_DOWNLOADS: usize = 32;
const VERSION_FILE: &str = ".tenon-version";
const SKILL_FILE: &str = "SKILL.md";

struct Entry {
    name: String,
    files: Vec<String>,
    version: Option<String>,
}

fn entry(value: &Value) -> Option<Entry> {
    let files = value["files"].as_array()?.iter();
    let files = files.map(|file| Some(file.as_str()?.to_owned()));
    Some(Entry {
        name: value["name"].as_str()?.to_owned(),
        files: files.collect::<Option<_>>()?,
        version: match value.get("version") {
            None => None,
            Some(version) => Some(version.as_str()?.to_owned()),
        },
    })
}

fn is_plain(segment: &str) -> bool {
    !matches!(segment, "" | "." | "..") && !segment.contains(['/', '\\', '\0'])
}

fn decoded(segment: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(segment.len());
    let mut rest = segment.as_bytes();
    while let Some((first, after)) = rest.split_first() {
        if *first != b'%' {
            bytes.push(*first);
            rest = after;
            continue;
        }
        let digits = after.get(..2)?;
        if !digits.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        let digits = std::str::from_utf8(digits).ok()?;
        bytes.push(u8::from_str_radix(digits, 16).ok()?);
        rest = &after[2..];
    }
    String::from_utf8(bytes).ok()
}

fn is_inside(file: &str) -> bool {
    !file.contains(['\\', '\0', '?', '#'])
        && Url::parse(file).is_err()
        && !file.as_bytes().get(1).is_some_and(|second| *second == b':')
        && file
            .split('/')
            .all(|segment| decoded(segment).is_some_and(|segment| is_plain(&segment)))
}

async fn download(client: &Client, url: Url, target: &Path) -> Option<()> {
    if target.exists() {
        return Some(());
    }
    let body = get(client, url.as_str(), None).await?.bytes().await.ok()?;
    fs::create_dir_all(target.parent()?).ok()?;
    fs::write(target, body).ok()
}

struct Source {
    client: Client,
    base: Url,
    cache: PathBuf,
    slots: Semaphore,
}

impl Source {
    async fn fetch(self: &Arc<Self>, entry: &Entry, folder: &Path) -> bool {
        let mut address = self.base.clone();
        let Ok(mut path) = address.path_segments_mut() else {
            return false;
        };
        path.pop_if_empty().push(&entry.name).push("");
        drop(path);
        let mut downloads = JoinSet::new();
        for file in &entry.files {
            let Ok(url) = address.join(file) else {
                return false;
            };
            let (source, target) = (self.clone(), folder.join(file));
            downloads.spawn(async move {
                let _slot = source.slots.acquire().await;
                download(&source.client, url, &target).await.is_some()
            });
        }
        downloads.join_all().await.into_iter().all(|done| done)
    }

    async fn update(self: &Arc<Self>, entry: &Entry, version: &str, root: &Path) {
        let token = ids::ascending("skill");
        let staging = self.cache.join(format!("{}.tmp-{token}", entry.name));
        if self.fetch(entry, &staging).await
            && staging.join(SKILL_FILE).exists()
            && fs::write(staging.join(VERSION_FILE), version).is_ok()
        {
            let backup = self.cache.join(format!("{}.old-{token}", entry.name));
            let kept = fs::rename(root, &backup).is_ok();
            if (kept || !root.exists()) && fs::rename(&staging, root).is_err() && kept {
                let _ = fs::rename(&backup, root);
            }
            let _ = fs::remove_dir_all(backup);
        }
        let _ = fs::remove_dir_all(staging);
    }

    async fn sync(self: Arc<Self>, entry: Entry) -> Option<String> {
        let root = self.cache.join(&entry.name);
        let current = files::read(&root.join(VERSION_FILE).to_string_lossy());
        let current = current.ok().map(|version| version.text);
        match &entry.version {
            Some(version) if current.as_ref() != Some(version) => {
                self.update(&entry, version, &root).await;
            }
            _ => drop(self.fetch(&entry, &root).await),
        }
        let found = root.join(SKILL_FILE).exists();
        found.then(|| root.to_string_lossy().into_owned())
    }
}

async fn index(client: &Client, base: &Url) -> Option<Vec<Entry>> {
    let url = base.join("index.json").ok()?;
    let answer = get(client, url.as_str(), Some("application/json")).await?;
    let listing: Value = serde_json::from_slice(&answer.bytes().await.ok()?).ok()?;
    listing["skills"].as_array()?.iter().map(entry).collect()
}

pub async fn pull(client: &Client, cache: &Path, url: &str) -> Vec<String> {
    let Ok(base) = Url::parse(&format!("{}/", url.strip_suffix('/').unwrap_or(url))) else {
        return Vec::new();
    };
    let Some(entries) = index(client, &base).await else {
        return Vec::new();
    };
    let source = Arc::new(Source {
        client: client.clone(),
        base,
        cache: cache.join("skills"),
        slots: Semaphore::new(MAX_DOWNLOADS),
    });
    let safe = entries.into_iter().filter(|entry| {
        entry.files.iter().any(|file| file == SKILL_FILE)
            && is_plain(&entry.name)
            && entry.files.iter().all(|file| is_inside(file))
    });
    let syncs: Vec<_> = safe
        .map(|entry| tokio::spawn(source.clone().sync(entry)))
        .collect();
    let mut found = Vec::new();
    for sync in syncs {
        found.extend(sync.await.ok().flatten());
    }
    found
}
