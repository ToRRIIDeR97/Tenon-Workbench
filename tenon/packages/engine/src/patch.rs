use crate::json::{is_js_space, js_trim};
use serde::Deserialize;
use serde_json::{Map, Value};

const BEGIN: &str = "*** Begin Patch";
const END: &str = "*** End Patch";
const ADD: &str = "*** Add File:";
const DELETE: &str = "*** Delete File:";
const UPDATE: &str = "*** Update File:";
const MOVE: &str = "*** Move to:";
const END_OF_FILE: &str = "*** End of File";
const BOM: char = '\u{FEFF}';

#[derive(Debug, Default, Deserialize, PartialEq)]
pub struct Chunk {
    #[serde(default, alias = "oldLines", alias = "old_lines")]
    pub old: Vec<String>,
    #[serde(default, alias = "newLines", alias = "new_lines")]
    pub new: Vec<String>,
    #[serde(default, alias = "changeContext", alias = "change_context")]
    pub context: Option<String>,
    #[serde(default, alias = "endOfFile", alias = "is_end_of_file")]
    pub eof: Option<bool>,
}

#[derive(Debug, PartialEq)]
pub enum Hunk {
    Add {
        path: String,
        contents: String,
    },
    Delete {
        path: String,
    },
    Update {
        path: String,
        moved: Option<String>,
        chunks: Vec<Chunk>,
    },
}

pub struct Update {
    pub content: String,
    pub bom: bool,
    pub diff: String,
}

pub fn parse(text: &str, strict: bool) -> Result<Vec<Hunk>, String> {
    let cleaned = strip_heredoc(js_trim(text));
    let lines: Vec<&str> = cleaned.split('\n').collect();
    let begin = lines.iter().position(|line| js_trim(line) == BEGIN);
    let end = lines.iter().position(|line| js_trim(line) == END);
    match (begin, end) {
        (Some(begin), Some(end)) if begin < end => {
            if strict {
                parse_strict(&lines, begin + 1, end)
            } else {
                Ok(parse_lenient(&lines, begin + 1, end))
            }
        }
        _ => Err("Invalid patch format: missing Begin/End markers".into()),
    }
}

fn strip_heredoc(input: &str) -> &str {
    heredoc(input).unwrap_or(input)
}

fn heredoc(input: &str) -> Option<&str> {
    let mut at = 0;
    if let Some(rest) = input.strip_prefix("cat") {
        let spaces = rest.len() - rest.trim_start_matches(is_js_space).len();
        if spaces > 0 && rest[spaces..].starts_with("<<") {
            at = 3 + spaces;
        }
    }
    if !input[at..].starts_with("<<") {
        return None;
    }
    at += 2;
    if input[at..].starts_with(['\'', '"']) {
        at += 1;
    }
    let word = input[at..]
        .bytes()
        .take_while(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
        .count();
    if word == 0 {
        return None;
    }
    let tag = &input[at..at + word];
    at += word;
    if input[at..].starts_with(['\'', '"']) {
        at += 1;
    }
    let run = input[at..].len() - input[at..].trim_start_matches(is_js_space).len();
    let tail = input.trim_end_matches(is_js_space).len();
    let breaks: Vec<usize> = input[at..at + run]
        .match_indices('\n')
        .map(|(index, _)| at + index + 1)
        .collect();
    for start in breaks.into_iter().rev() {
        for (index, _) in input[start..].match_indices('\n') {
            let end = start + index;
            let after = end + 1;
            if input[after..].starts_with(tag) && after + tag.len() >= tail {
                return Some(&input[start..end]);
            }
        }
    }
    None
}

fn header<'a>(line: &'a str, marker: &str) -> Option<&'a str> {
    line.strip_prefix(marker).map(js_trim)
}

fn parse_lenient(lines: &[&str], start: usize, end: usize) -> Vec<Hunk> {
    let mut hunks = Vec::new();
    let mut index = start;
    while index < end {
        let line = lines[index];
        if let Some(path) = header(line, ADD).filter(|path| !path.is_empty()) {
            let mut content = Vec::new();
            index += 1;
            while index < lines.len() && !lines[index].starts_with("***") {
                if let Some(rest) = lines[index].strip_prefix('+') {
                    content.push(rest);
                }
                index += 1;
            }
            hunks.push(Hunk::Add {
                path: path.into(),
                contents: content.join("\n"),
            });
            continue;
        }
        if let Some(path) = header(line, DELETE).filter(|path| !path.is_empty()) {
            hunks.push(Hunk::Delete { path: path.into() });
            index += 1;
            continue;
        }
        if let Some(path) = header(line, UPDATE) {
            let mut next = index + 1;
            let moved = lines.get(next).and_then(|line| header(line, MOVE));
            if moved.is_some() {
                next += 1;
            }
            if path.is_empty() {
                index += 1;
                continue;
            }
            index = next;
            let mut chunks = Vec::new();
            while index < lines.len() && !lines[index].starts_with("***") {
                let Some(rest) = lines[index].strip_prefix("@@") else {
                    index += 1;
                    continue;
                };
                let context = js_trim(rest);
                let mut chunk = Chunk {
                    context: (!context.is_empty()).then(|| context.into()),
                    ..Chunk::default()
                };
                index += 1;
                while index < lines.len()
                    && !lines[index].starts_with("@@")
                    && !lines[index].starts_with("***")
                {
                    push_line(&mut chunk, lines[index]);
                    index += 1;
                }
                chunks.push(chunk);
            }
            hunks.push(Hunk::Update {
                path: path.into(),
                moved: moved.map(Into::into),
                chunks,
            });
            continue;
        }
        index += 1;
    }
    hunks
}

fn push_line(chunk: &mut Chunk, line: &str) -> bool {
    if let Some(rest) = line.strip_prefix(' ') {
        chunk.old.push(rest.into());
        chunk.new.push(rest.into());
    } else if let Some(rest) = line.strip_prefix('-') {
        chunk.old.push(rest.into());
    } else if let Some(rest) = line.strip_prefix('+') {
        chunk.new.push(rest.into());
    } else {
        return false;
    }
    true
}

fn parse_strict(lines: &[&str], start: usize, end: usize) -> Result<Vec<Hunk>, String> {
    let mut hunks = Vec::new();
    let mut index = start;
    while index < end {
        let line = lines[index];
        if let Some(path) = header(line, ADD) {
            if path.is_empty() {
                return Err("Invalid add file path".into());
            }
            let mut content = Vec::new();
            index += 1;
            while index < lines.len() && !lines[index].starts_with("***") {
                let Some(rest) = lines[index].strip_prefix('+') else {
                    return Err(format!("Invalid add file line: {}", lines[index]));
                };
                content.push(rest);
                index += 1;
            }
            hunks.push(Hunk::Add {
                path: path.into(),
                contents: content.join("\n"),
            });
            continue;
        }
        if let Some(path) = header(line, DELETE) {
            if path.is_empty() {
                return Err("Invalid delete file path".into());
            }
            hunks.push(Hunk::Delete { path: path.into() });
            index += 1;
            continue;
        }
        if let Some(path) = header(line, UPDATE) {
            if path.is_empty() {
                return Err("Invalid update file path".into());
            }
            index += 1;
            let moved = lines.get(index).and_then(|line| header(line, MOVE));
            if let Some(moved) = moved {
                if moved.is_empty() {
                    return Err("Invalid move file path".into());
                }
                index += 1;
            }
            let mut chunks = Vec::new();
            while index < lines.len() && !lines[index].starts_with("***") {
                let Some(rest) = lines[index].strip_prefix("@@") else {
                    return Err(format!("Invalid update file line: {}", lines[index]));
                };
                let context = js_trim(rest);
                let mut chunk = Chunk {
                    context: (!context.is_empty()).then(|| context.into()),
                    ..Chunk::default()
                };
                index += 1;
                while index < lines.len() && !lines[index].starts_with("@@") {
                    let line = lines[index];
                    if line == END_OF_FILE {
                        chunk.eof = Some(true);
                        index += 1;
                        break;
                    }
                    if line.starts_with("***") {
                        break;
                    }
                    if !push_line(&mut chunk, line) {
                        return Err(format!("Invalid update chunk line: {line}"));
                    }
                    index += 1;
                }
                chunks.push(chunk);
            }
            if chunks.is_empty() {
                return Err(format!(
                    "Invalid update hunk for {path}: expected at least one @@ chunk"
                ));
            }
            hunks.push(Hunk::Update {
                path: path.into(),
                moved: moved.map(Into::into),
                chunks,
            });
            continue;
        }
        return Err(format!("Invalid patch line: {line}"));
    }
    Ok(hunks)
}

pub fn hunks_json(hunks: &[Hunk], strict: bool) -> String {
    let keys = if strict {
        [
            "movePath",
            "oldLines",
            "newLines",
            "changeContext",
            "endOfFile",
        ]
    } else {
        [
            "move_path",
            "old_lines",
            "new_lines",
            "change_context",
            "is_end_of_file",
        ]
    };
    let list: Vec<Value> = hunks
        .iter()
        .map(|hunk| {
            let mut out = Map::new();
            match hunk {
                Hunk::Add { path, contents } => {
                    out.insert("type".into(), "add".into());
                    out.insert("path".into(), path.as_str().into());
                    out.insert("contents".into(), contents.as_str().into());
                }
                Hunk::Delete { path } => {
                    out.insert("type".into(), "delete".into());
                    out.insert("path".into(), path.as_str().into());
                }
                Hunk::Update {
                    path,
                    moved,
                    chunks,
                } => {
                    out.insert("type".into(), "update".into());
                    out.insert("path".into(), path.as_str().into());
                    if let Some(moved) = moved {
                        out.insert(keys[0].into(), moved.as_str().into());
                    }
                    let chunks = chunks
                        .iter()
                        .map(|chunk| {
                            let mut item = Map::new();
                            item.insert(keys[1].into(), chunk.old.clone().into());
                            item.insert(keys[2].into(), chunk.new.clone().into());
                            if let Some(context) = &chunk.context {
                                item.insert(keys[3].into(), context.as_str().into());
                            }
                            if chunk.eof == Some(true) {
                                item.insert(keys[4].into(), true.into());
                            }
                            Value::Object(item)
                        })
                        .collect::<Vec<_>>();
                    out.insert("chunks".into(), chunks.into());
                }
            }
            Value::Object(out)
        })
        .collect();
    Value::Array(list).to_string()
}

pub fn chunks(json: &str) -> Result<Vec<Chunk>, String> {
    serde_json::from_str(json).map_err(|error| error.to_string())
}

fn split_bom(text: &str) -> (bool, &str) {
    match text.strip_prefix(BOM) {
        Some(rest) => (true, rest),
        None => (false, text),
    }
}

pub fn derive(
    path: &str,
    chunks: &[Chunk],
    original: &str,
    strict: bool,
) -> Result<Update, String> {
    let (bom, text) = split_bom(original);
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let mut replacements: Vec<(usize, usize, &[String])> = Vec::new();
    let mut at = 0;
    for chunk in chunks {
        if let Some(context) = chunk
            .context
            .as_deref()
            .filter(|context| !context.is_empty())
        {
            let found = seek(&lines, &[context], at, false)
                .ok_or_else(|| format!("Failed to find context '{context}' in {path}"))?;
            at = found + 1;
        }
        if chunk.old.is_empty() {
            let insert = if !strict && lines.last() == Some(&"") {
                lines.len() - 1
            } else {
                lines.len()
            };
            replacements.push((insert, 0, &chunk.new));
            continue;
        }
        let eof = chunk.eof == Some(true);
        let mut pattern: &[String] = &chunk.old;
        let mut insert: &[String] = &chunk.new;
        let mut found = seek(&lines, pattern, at, eof);
        if found.is_none() && pattern.last().is_some_and(String::is_empty) {
            pattern = &pattern[..pattern.len() - 1];
            if insert.last().is_some_and(String::is_empty) {
                insert = &insert[..insert.len() - 1];
            }
            found = seek(&lines, pattern, at, eof);
        }
        let Some(found) = found else {
            return Err(format!(
                "Failed to find expected lines in {path}:\n{}",
                chunk.old.join("\n")
            ));
        };
        replacements.push((found, pattern.len(), insert));
        at = found + pattern.len();
    }
    replacements.sort_by_key(|item| item.0);
    let mut updated = lines.clone();
    for (start, remove, insert) in replacements.into_iter().rev() {
        let start = start.min(updated.len());
        let end = (start + remove).min(updated.len());
        updated.splice(start..end, insert.iter().map(String::as_str));
    }
    if updated.last() != Some(&"") {
        updated.push("");
    }
    let joined = updated.join("\n");
    let (next_bom, content) = split_bom(&joined);
    let diff = if strict {
        String::new()
    } else {
        unified(text, content)
    };
    Ok(Update {
        content: content.into(),
        bom: bom || next_bom,
        diff,
    })
}

fn seek<S: AsRef<str>>(lines: &[&str], pattern: &[S], start: usize, eof: bool) -> Option<usize> {
    if pattern.is_empty() {
        return None;
    }
    let compares: [fn(&str, &str) -> bool; 4] = [
        |left, right| left == right,
        |left, right| left.trim_end_matches(is_js_space) == right.trim_end_matches(is_js_space),
        |left, right| js_trim(left) == js_trim(right),
        |left, right| normalize(js_trim(left)) == normalize(js_trim(right)),
    ];
    let fits = |offset: usize, compare: fn(&str, &str) -> bool| {
        pattern
            .iter()
            .enumerate()
            .all(|(index, line)| compare(lines[offset + index], line.as_ref()))
    };
    let last = lines.len().checked_sub(pattern.len())?;
    for compare in compares {
        if eof && last >= start && fits(last, compare) {
            return Some(last);
        }
        for offset in start..=last {
            if fits(offset, compare) {
                return Some(offset);
            }
        }
    }
    None
}

fn normalize(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '\u{2018}'..='\u{201B}' => out.push('\''),
            '\u{201C}'..='\u{201F}' => out.push('"'),
            '\u{2010}'..='\u{2015}' => out.push('-'),
            '\u{2026}' => out.push_str("..."),
            '\u{00A0}' => out.push(' '),
            _ => out.push(c),
        }
    }
    out
}

fn unified(old: &str, new: &str) -> String {
    let old: Vec<&str> = old.split('\n').collect();
    let new: Vec<&str> = new.split('\n').collect();
    let mut diff = String::from("@@ -1 +1 @@\n");
    let mut changed = false;
    for index in 0..old.len().max(new.len()) {
        let before = old.get(index).copied().unwrap_or("");
        let after = new.get(index).copied().unwrap_or("");
        if before != after {
            if !before.is_empty() {
                diff.push('-');
                diff.push_str(before);
                diff.push('\n');
            }
            if !after.is_empty() {
                diff.push('+');
                diff.push_str(after);
                diff.push('\n');
            }
            changed = true;
        } else if !before.is_empty() {
            diff.push(' ');
            diff.push_str(before);
            diff.push('\n');
        }
    }
    if changed {
        diff
    } else {
        String::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_applies_both_dialects() {
        let text = "cat <<'EOF'\n*** Begin Patch\n*** Update File: a.txt\n@@ fn main\n-old\n+new\n*** End of File\n*** End Patch\nEOF";
        let strict = parse(text, true).unwrap();
        let Hunk::Update { chunks, .. } = &strict[0] else {
            panic!()
        };
        assert_eq!(chunks[0].eof, Some(true));
        let lenient = parse(text, false).unwrap();
        let Hunk::Update { chunks, .. } = &lenient[0] else {
            panic!()
        };
        assert_eq!(chunks[0].eof, None);
        let update = derive("a.txt", chunks, "\u{FEFF}fn main\nold\n", false).unwrap();
        assert_eq!(update.content, "fn main\nnew\n");
        assert!(update.bom);
        assert_eq!(update.diff, "@@ -1 +1 @@\n fn main\n-old\n+new\n");
        assert_eq!(
            parse("*** Begin Patch\nbad\n*** End Patch", true).unwrap_err(),
            "Invalid patch line: bad"
        );
    }
}
