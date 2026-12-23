use std::path::Path;

use regex::Regex;

use crate::instructions::{find_up, folders};
use crate::tools::files;
use crate::tools::paths::{parent_of, relative, resolve, slashed, Folder};

#[derive(Clone, Copy, Debug)]
pub enum Root {
    Folder,
    Near(&'static [&'static str]),
    Strict(&'static [&'static str]),
    Unless {
        near: &'static [&'static str],
        unless: &'static [&'static str],
    },
    Java,
    Nix,
    Rust,
}

fn nearest(file: &str, stop: &str, names: &[&str]) -> Option<String> {
    let found = folders(&parent_of(file), stop).find_map(|folder| {
        let mut files = names.iter().map(|name| resolve(&folder, name));
        files.find(|file| Path::new(file).exists())
    });
    found.map(|file| parent_of(&file))
}

fn declares(pom: &str, folder: &str) -> bool {
    let tidy = |path: &str| {
        let path = slashed(path);
        path.strip_suffix('/').unwrap_or(&path).to_owned()
    };
    let folder = tidy(folder);
    if folder.is_empty() {
        return false;
    }
    let pattern = |text: &str| Regex::new(text).expect("a valid pattern");
    let comments = pattern(r"(?s)<!--.*?-->");
    let module = pattern(r"<module>\s*([^<]+?)\s*</module>");
    let blocks = pattern(r"(?s)<modules>.*?</modules>");
    let found = blocks.find_iter(pom).any(|block| {
        let block = comments.replace_all(block.as_str(), "");
        let found = module.captures_iter(&block).any(|found| {
            let name = slashed(&found[1]);
            tidy(name.strip_prefix("./").unwrap_or(&name)) == folder
        });
        found
    });
    found
}

fn java(file: &str, stop: &str) -> Option<String> {
    let settings = ["settings.gradle", "settings.gradle.kts"];
    let settings = nearest(file, stop, &settings);
    if settings.is_none() {
        let wrapper = nearest(file, stop, &["gradlew", "gradlew.bat"]);
        let build = || nearest(file, stop, &["build.gradle", "build.gradle.kts"]);
        if let Some(found) = wrapper.or_else(build) {
            return Some(found);
        }
    }
    if settings.is_some() {
        return settings;
    }
    let mut poms = find_up("pom.xml", &parent_of(file), stop).into_iter();
    let Some(first) = poms.next() else {
        return nearest(file, stop, &[".project", ".classpath"]);
    };
    let mut root = parent_of(&first);
    for pom in poms {
        let parent = parent_of(&pom);
        let content = files::read(&pom).map(|pom| pom.text).unwrap_or_default();
        if !declares(&content, &relative(&parent, &root)) {
            break;
        }
        root = parent;
    }
    Some(root)
}

fn cargo(file: &str, folder: &Folder) -> String {
    let found = nearest(file, folder.directory, &["Cargo.toml", "Cargo.lock"]);
    let found = found.unwrap_or_else(|| folder.directory.to_owned());
    let mut current = found.clone();
    loop {
        let parent = parent_of(&current);
        if parent == current {
            return found;
        }
        let manifest = files::read(&resolve(&current, "Cargo.toml"));
        if manifest.is_ok_and(|manifest| manifest.text.contains("[workspace]")) {
            return current;
        }
        if !parent.starts_with(folder.worktree) {
            return found;
        }
        current = parent;
    }
}

impl Root {
    pub fn find(self, file: &str, folder: &Folder) -> Option<String> {
        let stop = folder.directory;
        let near = |names| nearest(file, stop, names).unwrap_or_else(|| stop.to_owned());
        match self {
            Self::Folder => Some(stop.to_owned()),
            Self::Near(names) => Some(near(names)),
            Self::Strict(names) => nearest(file, stop, names),
            Self::Unless {
                near: names,
                unless,
            } => nearest(file, stop, unless).is_none().then(|| near(names)),
            Self::Java => java(file, stop),
            Self::Nix => {
                let flake = near(&["flake.nix"]);
                let is_flake = flake != stop || folder.worktree.is_empty();
                Some(if is_flake {
                    flake
                } else {
                    folder.worktree.to_owned()
                })
            }
            Self::Rust => Some(cargo(file, folder)),
        }
    }
}
