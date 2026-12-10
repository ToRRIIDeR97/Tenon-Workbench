use std::collections::BTreeSet;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use ignore::{WalkBuilder, WalkState};
use napi_derive::napi;
use nucleo_matcher::pattern::{CaseMatching, Normalization, Pattern};
use nucleo_matcher::{Config, Matcher, Utf32Str};

const DEFAULT_FILE_LIMIT: u32 = 100_000;
const DEFAULT_HIT_LIMIT: u32 = 50;

#[napi(object)]
pub struct WorkspaceIndex {
    pub files: Vec<String>,
    pub directories: Vec<String>,
}

#[napi(object)]
pub struct FuzzyHit {
    pub text: String,
    pub score: u32,
}

pub fn index_workspace(base_path: &str, limit: Option<u32>) -> WorkspaceIndex {
    let file_limit = limit.unwrap_or(DEFAULT_FILE_LIMIT) as usize;
    let root = Path::new(base_path);
    let mut files = if file_limit > 0 {
        walk_files(root, file_limit)
    } else {
        Vec::new()
    };
    files.sort();
    files.truncate(file_limit);

    let mut directories = BTreeSet::new();
    for file in &files {
        let parts: Vec<&str> = file.split('/').collect();
        for depth in 1..parts.len() {
            directories.insert(format!("{}/", parts[..depth].join("/")));
        }
    }

    WorkspaceIndex {
        files,
        directories: directories.into_iter().collect(),
    }
}

fn walk_files(root: &Path, file_limit: usize) -> Vec<String> {
    let found = Mutex::new(Vec::new());
    let count = AtomicUsize::new(0);
    WalkBuilder::new(root)
        .hidden(true)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(false)
        .require_git(false)
        .follow_links(false)
        .build_parallel()
        .run(|| {
            let mut batch = Batch {
                local: Vec::new(),
                found: &found,
            };
            let count = &count;
            Box::new(move |entry| {
                if count.load(Ordering::Relaxed) >= file_limit {
                    return WalkState::Quit;
                }
                let Ok(entry) = entry else {
                    return WalkState::Continue;
                };
                if !entry.file_type().is_some_and(|kind| kind.is_file()) {
                    return WalkState::Continue;
                }
                let Ok(relative) = entry.path().strip_prefix(root) else {
                    return WalkState::Continue;
                };
                if relative.as_os_str().is_empty() {
                    return WalkState::Continue;
                }
                batch.local.push(normalize(relative));
                count.fetch_add(1, Ordering::Relaxed);
                if batch.local.len() >= 256 {
                    batch.flush();
                }
                WalkState::Continue
            })
        });
    found.into_inner().unwrap_or_default()
}

struct Batch<'a> {
    local: Vec<String>,
    found: &'a Mutex<Vec<String>>,
}

impl Batch<'_> {
    fn flush(&mut self) {
        if self.local.is_empty() {
            return;
        }
        if let Ok(mut shared) = self.found.lock() {
            shared.append(&mut self.local);
        }
    }
}

impl Drop for Batch<'_> {
    fn drop(&mut self) {
        self.flush();
    }
}

pub fn fuzzy_filter(query: &str, candidates: Vec<String>, limit: Option<u32>) -> Vec<FuzzyHit> {
    let hit_limit = limit.unwrap_or(DEFAULT_HIT_LIMIT) as usize;
    if hit_limit == 0 {
        return Vec::new();
    }
    if query.trim().is_empty() {
        return candidates
            .into_iter()
            .take(hit_limit)
            .map(|text| FuzzyHit { text, score: 0 })
            .collect();
    }

    let pattern = Pattern::parse(query, CaseMatching::Smart, Normalization::Smart);
    let mut matcher = Matcher::new(Config::DEFAULT.match_paths());
    let mut buffer = Vec::new();
    let mut scored: Vec<(u32, usize)> = candidates
        .iter()
        .enumerate()
        .filter_map(|(index, text)| {
            let score = pattern.score(Utf32Str::new(text, &mut buffer), &mut matcher)?;
            Some((score, index))
        })
        .collect();

    let take = hit_limit.min(scored.len());
    if take < scored.len() {
        scored.select_nth_unstable_by(take, |left, right| {
            compare_scored(*left, *right, &candidates)
        });
        scored.truncate(take);
    }
    scored.sort_unstable_by(|left, right| compare_scored(*left, *right, &candidates));

    scored
        .into_iter()
        .map(|(score, index)| FuzzyHit {
            text: candidates[index].clone(),
            score,
        })
        .collect()
}

fn compare_scored(
    left: (u32, usize),
    right: (u32, usize),
    candidates: &[String],
) -> std::cmp::Ordering {
    right
        .0
        .cmp(&left.0)
        .then_with(|| candidates[left.1].len().cmp(&candidates[right.1].len()))
        .then_with(|| candidates[left.1].cmp(&candidates[right.1]))
}

fn normalize(relative: &Path) -> String {
    relative
        .to_string_lossy()
        .replace(std::path::MAIN_SEPARATOR, "/")
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::{fuzzy_filter, index_workspace};

    fn temp_workspace() -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path =
            std::env::temp_dir().join(format!("tenon-native-{}-{unique}", std::process::id()));
        fs::create_dir_all(&path).expect("workspace");
        path
    }

    fn write(root: &Path, relative: &str, contents: &str) {
        let path = root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("parent");
        }
        fs::write(path, contents).expect("write");
    }

    fn cleanup(root: &Path) {
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn workspace_index_respects_gitignore_and_hidden_entries() {
        let root = temp_workspace();
        write(&root, ".gitignore", "*.log\nsub/ignored.rs\n");
        write(&root, "kept.txt", "kept");
        write(&root, "ignored.log", "ignored");
        write(&root, "sub/kept.rs", "kept");
        write(&root, "sub/ignored.rs", "ignored");
        write(&root, ".hidden.txt", "hidden");
        write(&root, ".git/config", "gitdir");

        let index = index_workspace(root.to_str().expect("utf8"), None);
        cleanup(&root);

        assert_eq!(index.files, vec!["kept.txt", "sub/kept.rs"]);
        assert_eq!(index.directories, vec!["sub/"]);
        assert!(index
            .files
            .iter()
            .chain(index.directories.iter())
            .all(|entry| !entry.contains('\\')));
    }

    #[test]
    fn workspace_index_collects_nested_directories() {
        let root = temp_workspace();
        write(&root, "sub/top.ts", "top");
        write(&root, "sub/deep/file.ts", "deep");
        write(&root, "root.ts", "root");

        let index = index_workspace(root.to_str().expect("utf8"), None);
        cleanup(&root);

        assert_eq!(
            index.files,
            vec!["root.ts", "sub/deep/file.ts", "sub/top.ts"]
        );
        assert_eq!(index.directories, vec!["sub/", "sub/deep/"]);
    }

    #[test]
    fn workspace_index_caps_files_at_the_limit() {
        let root = temp_workspace();
        write(&root, "a.ts", "a");
        write(&root, "b.ts", "b");
        write(&root, "c.ts", "c");

        let capped = index_workspace(root.to_str().expect("utf8"), Some(2));
        let none = index_workspace(root.to_str().expect("utf8"), Some(0));
        cleanup(&root);

        assert_eq!(capped.files.len(), 2);
        assert_eq!(none.files.len(), 0);
        assert_eq!(none.directories.len(), 0);
    }

    #[test]
    fn workspace_index_handles_missing_paths() {
        let root = temp_workspace().join("missing");
        let index = index_workspace(root.to_str().expect("utf8"), None);
        assert!(index.files.is_empty());
        assert!(index.directories.is_empty());
    }

    #[test]
    fn empty_query_returns_candidates_in_order() {
        let hits = fuzzy_filter(
            "   ",
            vec!["one.ts".into(), "two.ts".into(), "three.ts".into()],
            Some(2),
        );
        assert_eq!(
            hits.iter().map(|hit| hit.text.as_str()).collect::<Vec<_>>(),
            vec!["one.ts", "two.ts"]
        );
        assert!(hits.iter().all(|hit| hit.score == 0));
    }

    #[test]
    fn empty_query_uses_default_limit() {
        let candidates = (0..80).map(|index| format!("file-{index}.ts")).collect();
        let hits = fuzzy_filter("", candidates, None);
        assert_eq!(hits.len(), 50);
    }

    #[test]
    fn fuzzy_filter_sorts_matches_and_truncates() {
        let hits = fuzzy_filter(
            "app",
            vec![
                "src/app.tsx".into(),
                "src/application.ts".into(),
                "README.md".into(),
                "docs/report.md".into(),
            ],
            Some(10),
        );
        assert_eq!(hits.len(), 2);
        assert!(hits[0].score >= hits[1].score);
        assert!(hits.iter().all(|hit| !hit.text.contains("README")));

        let limited = fuzzy_filter(
            "app",
            vec!["src/app.tsx".into(), "src/application.ts".into()],
            Some(1),
        );
        assert_eq!(limited.len(), 1);
    }

    #[test]
    fn fuzzy_filter_is_case_insensitive_for_lowercase_queries() {
        let hits = fuzzy_filter("app", vec!["App.ts".into()], Some(10));
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].text, "App.ts");
    }

    #[test]
    fn fuzzy_filter_truncation_keeps_the_best_matches() {
        let candidates: Vec<String> = (0..200)
            .map(|index| format!("packages/component-{index}/src/app-{index}.ts"))
            .collect();
        let all = fuzzy_filter("component", candidates.clone(), Some(200));
        let limited = fuzzy_filter("component", candidates, Some(7));
        assert_eq!(limited.len(), 7);
        assert_eq!(
            limited
                .iter()
                .map(|hit| hit.text.as_str())
                .collect::<Vec<_>>(),
            all.iter()
                .take(7)
                .map(|hit| hit.text.as_str())
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn fuzzy_filter_matches_unicode_candidates() {
        let hits = fuzzy_filter(
            "café",
            vec!["src/cafe.ts".into(), "src/café.ts".into()],
            Some(10),
        );
        assert!(hits.iter().any(|hit| hit.text == "src/café.ts"));
    }

    #[test]
    fn fuzzy_filter_returns_nothing_without_matches() {
        let hits = fuzzy_filter("zzzzz", vec!["alpha.ts".into(), "beta.ts".into()], Some(10));
        assert!(hits.is_empty());
    }

    #[test]
    fn fuzzy_filter_honours_zero_limit() {
        let hits = fuzzy_filter("a", vec!["alpha.ts".into()], Some(0));
        assert!(hits.is_empty());
    }
}
