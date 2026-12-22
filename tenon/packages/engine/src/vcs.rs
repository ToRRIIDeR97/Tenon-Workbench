pub struct Chunk<'a> {
    pub file: Option<String>,
    pub patch: &'a str,
}

const HEADER: &str = "diff --git ";

pub fn split_patch(text: &str, truncated: bool) -> Vec<Chunk<'_>> {
    let mut starts = Vec::new();
    if text.starts_with(HEADER) {
        starts.push(0);
    }
    starts.extend(memchr::memmem::find_iter(text.as_bytes(), "\ndiff --git ").map(|found| found + 1));
    let mut chunks: Vec<Chunk> = starts
        .iter()
        .enumerate()
        .map(|(index, &start)| {
            let patch = &text[start..starts.get(index + 1).copied().unwrap_or(text.len())];
            Chunk { file: chunk_file(patch), patch }
        })
        .collect();
    if truncated {
        chunks.pop();
    }
    chunks
}

pub fn utf16_len(bytes: &[u8]) -> usize {
    if bytes.is_ascii() {
        return bytes.len();
    }
    bytes.iter().fold(0, |units, &byte| units + usize::from(byte & 0xc0 != 0x80) + usize::from(byte >= 0xf0))
}

fn terminator(ch: char) -> bool {
    matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

fn first_line<'a>(chunk: &'a str, prefix: &str) -> Option<&'a str> {
    let mut start = 0;
    loop {
        let rest = &chunk[start..];
        let end = rest.find(terminator).unwrap_or(rest.len());
        if let Some(value) = rest[..end].strip_prefix(prefix) {
            if !value.is_empty() {
                return Some(value);
            }
        }
        if end == rest.len() {
            return None;
        }
        start += end + rest[end..].chars().next().map_or(1, char::len_utf8);
    }
}

fn quoted(value: &str) -> Option<(String, usize)> {
    let mut out = String::new();
    let mut chars = value.char_indices().skip(1);
    while let Some((index, ch)) = chars.next() {
        if ch == '"' {
            return Some((out, index + 1));
        }
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next().map(|(_, next)| next) {
            Some('t') => out.push('\t'),
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            Some(next) => out.push(next),
            None => {}
        }
    }
    None
}

fn path_token(value: &str) -> String {
    if !value.starts_with('"') {
        return value.split('\t').next().unwrap_or_default().to_string();
    }
    quoted(value).map_or_else(|| value.to_string(), |(path, _)| path)
}

fn diff_path(value: Option<&str>) -> Option<String> {
    let value = value.filter(|value| !value.is_empty() && *value != "/dev/null")?;
    let file = path_token(value);
    Some(match file.strip_prefix("a/").or_else(|| file.strip_prefix("b/")) {
        Some(rest) => rest.to_string(),
        None => file,
    })
}

fn js_space(ch: char) -> bool {
    (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}'
}

fn header_path(header: &str) -> Option<String> {
    if header.starts_with('"') {
        let (_, end) = quoted(header)?;
        let second = header[end..].trim_start_matches(js_space);
        if second.is_empty() {
            return None;
        }
        if !second.starts_with('"') {
            return diff_path(Some(second));
        }
        return diff_path(quoted(second).map(|(path, _)| path).as_deref());
    }
    let separator = header.find(" b/")?;
    diff_path(Some(&header[separator + 1..]))
}

fn chunk_file(chunk: &str) -> Option<String> {
    let file = diff_path(first_line(chunk, "+++ ")).or_else(|| diff_path(first_line(chunk, "--- ")));
    if file.as_deref().is_some_and(|file| !file.is_empty()) {
        return file;
    }
    header_path(first_line(chunk, HEADER).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_and_names_chunks() {
        let text = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@\ndiff --git a/y b/y\ndeleted\n--- a/y\n+++ /dev/null\ndiff --git \"a/t\\tz\" \"b/t\\tz\"\nmode\n";
        let chunks = split_patch(text, false);
        let files: Vec<_> = chunks.iter().map(|chunk| chunk.file.clone()).collect();
        assert_eq!(files, vec![Some("x".into()), Some("y".into()), Some("t".into())]);
        assert_eq!(chunks.iter().map(|chunk| chunk.patch).collect::<String>(), text);
        assert_eq!(split_patch(text, true).len(), 2);
        assert!(split_patch("nothing", false).is_empty());
    }
}
