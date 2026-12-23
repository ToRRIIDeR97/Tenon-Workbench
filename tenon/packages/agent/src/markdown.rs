use tenon_engine::frontmatter::{load, Failure, Loaded};
use tenon_engine::json::is_js_space;
use tenon_engine::yaml::value::{Node, Text, Value};

pub struct Document {
    loaded: Loaded,
    pub content: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Entry {
    Missing,
    Text(String),
    Other,
}

impl Document {
    pub fn entry(&self, key: &str) -> Entry {
        let Some(Node::Object(object)) = self.loaded.graph.node(&self.loaded.data) else {
            return Entry::Missing;
        };
        match object.get(&Text::ascii(key)) {
            None | Some(Value::Undefined) => Entry::Missing,
            Some(Value::String(text)) => match text.plain() {
                Some(units) => Entry::Text(String::from_utf16_lossy(units)),
                None => Entry::Other,
            },
            Some(_) => Entry::Other,
        }
    }
}

fn explain(failure: Failure, source: &[u16]) -> String {
    match failure {
        Failure::Rejected(reason) => format!("front matter rejected: {reason}"),
        Failure::Yaml(message) | Failure::Engine(message) | Failure::Shape(message) => {
            String::from_utf16_lossy(&message)
        }
        Failure::Json(start, end) => {
            let text = String::from_utf16_lossy(&source[start..end]);
            match serde_json::from_str::<serde_json::Value>(&text) {
                Err(error) => error.to_string(),
                Ok(_) => "Invalid JSON".into(),
            }
        }
        Failure::Depth => "Maximum call stack size exceeded.".into(),
    }
}

fn is_key(name: &str) -> bool {
    let mut letters = name.chars();
    let first = letters.next();
    first.is_some_and(|letter| letter == '_' || letter.is_ascii_alphabetic())
        && letters.all(|letter| letter == '_' || letter.is_ascii_alphanumeric())
}

fn quoted(line: &str) -> Option<String> {
    let trimmed = line.trim_matches(is_js_space);
    if trimmed.is_empty() || trimmed.starts_with('#') || line.starts_with(is_js_space) {
        return None;
    }
    let (key, value) = line.split_once(':')?;
    let key = key.trim_end_matches(is_js_space);
    let value = value.trim_start_matches(is_js_space);
    if !is_key(key) || value.contains(['\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    let value = value.trim_end_matches(is_js_space);
    if value.starts_with(['"', '\'']) || !value.contains(':') {
        return None;
    }
    Some(format!("{key}: |-\n  {value}"))
}

pub fn sanitize(content: &str) -> String {
    let start = match content.strip_prefix("---") {
        Some(rest) if rest.starts_with("\r\n") => 5,
        Some(rest) if rest.starts_with('\n') => 4,
        _ => return content.to_owned(),
    };
    let Some(length) = content[start..].find("\n---") else {
        return content.to_owned();
    };
    let block = &content[start..start + length];
    let block = block.strip_suffix('\r').unwrap_or(block);
    let lines = block.split('\n').enumerate().map(|(index, line)| {
        let last = index == block.matches('\n').count();
        let line = if last {
            line
        } else {
            line.strip_suffix('\r').unwrap_or(line)
        };
        quoted(line).unwrap_or_else(|| line.to_owned())
    });
    let lines: Vec<_> = lines.collect();
    format!(
        "{}{}{}",
        &content[..start],
        lines.join("\n"),
        &content[start + block.len()..]
    )
}

fn read(text: &str) -> Result<Document, (Failure, Vec<u16>)> {
    let source: Vec<u16> = text.encode_utf16().collect();
    match load(&source) {
        Ok(loaded) => Ok(Document {
            content: String::from_utf16_lossy(&source[loaded.content..]),
            loaded,
        }),
        Err(failure) => Err((failure, source)),
    }
}

pub fn parse(text: &str) -> Result<Document, String> {
    read(text)
        .or_else(|(failure, source)| match failure {
            Failure::Rejected(_) => Err((failure, source)),
            _ => read(&sanitize(text)),
        })
        .map_err(|(failure, source)| explain(failure, &source))
}
