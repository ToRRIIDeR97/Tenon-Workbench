pub mod glob;
pub mod grep;
pub mod list;

use serde_json::Value;

const MAX_RECORD_BYTES: usize = 64 * 1024;
const MAX_TEXT_UNITS: usize = 2000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Match {
    pub path: String,
    pub line: u64,
    pub text: String,
}

fn shown_path(path: &str) -> String {
    let mut path = path;
    while let Some(rest) = path.strip_prefix("./").or_else(|| path.strip_prefix(".\\")) {
        path = rest;
    }
    path.trim_start_matches(['/', '\\']).replace('\\', "/")
}

fn shortened(text: &str) -> String {
    let mut units = 0;
    for (index, letter) in text.char_indices() {
        units += letter.len_utf16();
        if units > MAX_TEXT_UNITS {
            return format!("{}...", &text[..index]);
        }
    }
    text.to_owned()
}

fn parse(line: &str) -> Result<Match, String> {
    if line.len() > MAX_RECORD_BYTES {
        return Err(format!(
            "Ripgrep JSON record exceeded {MAX_RECORD_BYTES} bytes"
        ));
    }
    let record: Value =
        serde_json::from_str(line).map_err(|_| "Invalid ripgrep JSON output".to_owned())?;
    let data = &record["data"];
    match (
        &data["path"]["text"],
        &data["lines"]["text"],
        data["line_number"].as_u64(),
    ) {
        (Value::String(path), Value::String(text), Some(line)) => Ok(Match {
            path: shown_path(path),
            line,
            text: shortened(text),
        }),
        _ => Err("Invalid ripgrep match output".into()),
    }
}

pub fn matches(
    cwd: &str,
    pattern: &str,
    include: Option<&str>,
    limit: usize,
) -> Result<Vec<Match>, String> {
    match grep::grep(cwd, pattern, None, include, limit) {
        grep::Outcome::Invalid(message) => Err(message),
        grep::Outcome::Lines(lines) => {
            let mut found = lines
                .iter()
                .map(|line| parse(line))
                .collect::<Result<Vec<_>, _>>()?;
            found.truncate(limit);
            Ok(found)
        }
    }
}

pub fn files(cwd: &str, pattern: &str, limit: usize) -> Vec<String> {
    let globs = [pattern.to_owned(), "!**/.git/**".to_owned()];
    list::list(cwd, &globs, false, false, limit)
}
