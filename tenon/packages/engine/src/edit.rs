use crate::json::{is_js_space, js_trim, utf16_len};
use memchr::memmem;

const THRESHOLD: f64 = 0.65;
const IDENTICAL: &str = "No changes to apply: oldString and newString are identical.";
const EMPTY: &str = "oldString cannot be empty when editing an existing file. Provide the exact text to replace, or use write for an intentional full-file replacement.";
const TOO_LARGE: &str = "Refusing replacement because the matched span is much larger than oldString. Re-read the file and provide the full exact oldString for the intended replacement.";
const NOT_FOUND: &str = "Could not find oldString in the file. It must match exactly, including whitespace, indentation, and line endings.";
const MULTIPLE: &str =
    "Found multiple matches for oldString. Provide more surrounding context to make the match unique.";

type Outcome = Option<Result<String, String>>;
type Visit<'a> = dyn FnMut(&str) -> Outcome + 'a;
type Replacer = fn(&Text, &str, &mut Visit) -> Outcome;

struct Text<'a> {
    content: &'a str,
    lines: Vec<&'a str>,
    trimmed: Vec<&'a str>,
    starts: Vec<usize>,
}

impl<'a> Text<'a> {
    fn new(content: &'a str) -> Self {
        let lines: Vec<&str> = content.split('\n').collect();
        let trimmed = lines.iter().map(|line| js_trim(line)).collect();
        let starts = lines
            .iter()
            .scan(0, |at, line| {
                let start = *at;
                *at += line.len() + 1;
                Some(start)
            })
            .collect();
        Text {
            content,
            lines,
            trimmed,
            starts,
        }
    }

    fn block(&self, start: usize, end: usize) -> &'a str {
        &self.content[self.starts[start]..self.starts[end] + self.lines[end].len()]
    }

    fn lines_from(&self, start: usize, count: usize) -> &'a str {
        if count == 0 {
            return &self.content[self.starts[start]..self.starts[start]];
        }
        self.block(start, start + count - 1)
    }
}

pub fn replace(content: &str, old: &str, new: &str, all: bool) -> Result<String, String> {
    if old == new {
        return Err(IDENTICAL.into());
    }
    if old.is_empty() {
        return Err(EMPTY.into());
    }
    let mut found = false;
    let mut visit = |search: &str| -> Outcome {
        let index = locate(content, search)?;
        found = true;
        if disproportionate(search, old) {
            return Some(Err(TOO_LARGE.into()));
        }
        if all {
            return Some(Ok(replace_all(content, search, new)));
        }
        if memmem::rfind(content.as_bytes(), search.as_bytes()) != Some(index) {
            return None;
        }
        Some(Ok(format!(
            "{}{}{}",
            &content[..index],
            new,
            &content[index + search.len()..]
        )))
    };
    let replacers: [Replacer; 9] = [
        simple,
        line_trimmed,
        block_anchor,
        whitespace_normalized,
        indentation_flexible,
        escape_normalized,
        trimmed_boundary,
        context_aware,
        multi_occurrence,
    ];
    let text = Text::new(content);
    for replacer in replacers {
        if let Some(outcome) = replacer(&text, old, &mut visit) {
            return outcome;
        }
    }
    Err(if found { MULTIPLE } else { NOT_FOUND }.into())
}

fn replace_all(content: &str, search: &str, new: &str) -> String {
    let mut out = String::with_capacity(content.len());
    let mut last = 0;
    let positions: Vec<usize> = if search.is_empty() {
        content
            .char_indices()
            .map(|(index, _)| index)
            .chain(std::iter::once(content.len()))
            .collect()
    } else {
        memmem::find_iter(content.as_bytes(), search.as_bytes()).collect()
    };
    for at in positions {
        out.push_str(&content[last..at]);
        substitute(&mut out, new, content, at, search.len());
        last = at + search.len();
    }
    out.push_str(&content[last..]);
    out
}

fn substitute(out: &mut String, replacement: &str, content: &str, at: usize, length: usize) {
    let mut chars = replacement.char_indices().peekable();
    while let Some((_, c)) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        match chars.peek().map(|(_, next)| *next) {
            Some('$') => out.push('$'),
            Some('&') => out.push_str(&content[at..at + length]),
            Some('`') => out.push_str(&content[..at]),
            Some('\'') => out.push_str(&content[at + length..]),
            _ => {
                out.push('$');
                continue;
            }
        }
        chars.next();
    }
}

fn locate(haystack: &str, needle: &str) -> Option<usize> {
    memmem::find(haystack.as_bytes(), needle.as_bytes())
}

fn disproportionate(search: &str, old: &str) -> bool {
    let old_lines = old.matches('\n').count() + 1;
    let search_lines = search.matches('\n').count() + 1;
    if search_lines >= (old_lines + 3).max(old_lines * 2) {
        return true;
    }
    if old_lines == 1 {
        return false;
    }
    let old_length = utf16_len(js_trim(old));
    utf16_len(js_trim(search)) > (old_length + 500).max(old_length * 4)
}

fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<u16> = a.encode_utf16().collect();
    let b: Vec<u16> = b.encode_utf16().collect();
    if a.is_empty() || b.is_empty() {
        return a.len().max(b.len());
    }
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    let mut current = vec![0; b.len() + 1];
    for i in 1..=a.len() {
        current[0] = i;
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            current[j] = (current[j - 1] + 1)
                .min(previous[j] + 1)
                .min(previous[j - 1] + cost);
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[b.len()]
}

fn without_trailing_empty(text: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    lines
}

fn simple(_: &Text, find: &str, visit: &mut Visit) -> Outcome {
    visit(find)
}

fn line_trimmed(text: &Text, find: &str, visit: &mut Visit) -> Outcome {
    let lines = &text.lines;
    let search = without_trailing_empty(find);
    let last = lines.len().checked_sub(search.len())?;
    let want: Vec<&str> = search.iter().map(|line| js_trim(line)).collect();
    for i in 0..=last {
        let matches = want
            .iter()
            .enumerate()
            .all(|(j, line)| text.trimmed[i + j] == *line);
        if matches {
            if let Some(outcome) = visit(text.lines_from(i, search.len())) {
                return Some(outcome);
            }
        }
    }
    None
}

fn similarity(trimmed: &[&str], search: &[&str], start: usize, end: usize, single: bool) -> f64 {
    let actual = end - start + 1;
    let size = search.len();
    let checked = (size as i64 - 2).min(actual as i64 - 2);
    if checked <= 0 {
        return 1.0;
    }
    let checked = checked as f64;
    let mut total = 0.0;
    let mut j = 1;
    while j < size - 1 && j < actual - 1 {
        let original = trimmed[start + j];
        let wanted = js_trim(search[j]);
        let longest = utf16_len(original).max(utf16_len(wanted));
        if longest > 0 {
            let distance = levenshtein(original, wanted) as f64;
            if single {
                total += (1.0 - distance / longest as f64) / checked;
                if total >= THRESHOLD {
                    break;
                }
            } else {
                total += 1.0 - distance / longest as f64;
            }
        }
        j += 1;
    }
    if single {
        total
    } else {
        total / checked
    }
}

fn block_anchor(text: &Text, find: &str, visit: &mut Visit) -> Outcome {
    let lines = &text.lines;
    if find.split('\n').count() < 3 {
        return None;
    }
    let search = without_trailing_empty(find);
    let first = js_trim(search[0]);
    let last = js_trim(search[search.len() - 1]);
    let size = search.len();
    let delta = 1.max(size / 4);
    let mut candidates = Vec::new();
    for i in 0..lines.len() {
        if text.trimmed[i] != first {
            continue;
        }
        if let Some(j) = (i + 2..lines.len()).find(|&j| text.trimmed[j] == last) {
            if (j - i + 1).abs_diff(size) <= delta {
                candidates.push((i, j));
            }
        }
    }
    let chosen = match candidates.as_slice() {
        [] => return None,
        [(start, end)] => (similarity(&text.trimmed, &search, *start, *end, true) >= THRESHOLD)
            .then_some((*start, *end)),
        _ => {
            let mut best = None;
            let mut most = -1.0;
            for &(start, end) in &candidates {
                let score = similarity(&text.trimmed, &search, start, end, false);
                if score > most {
                    most = score;
                    best = Some((start, end));
                }
            }
            best.filter(|_| most >= THRESHOLD)
        }
    }?;
    visit(text.block(chosen.0, chosen.1))
}

fn collapse(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut space = false;
    for c in text.chars() {
        if is_js_space(c) {
            space = true;
        } else {
            if space {
                out.push(' ');
                space = false;
            }
            out.push(c);
        }
    }
    if space {
        out.push(' ');
    }
    js_trim(&out).to_string()
}

fn words_match<'a>(line: &'a str, words: &[&str]) -> Option<&'a str> {
    let starts = line
        .char_indices()
        .map(|(index, _)| index)
        .chain(std::iter::once(line.len()));
    for start in starts {
        let mut at = start;
        let mut ok = true;
        for (index, word) in words.iter().enumerate() {
            if index > 0 {
                let rest = &line[at..];
                let spaces = rest.len() - rest.trim_start_matches(is_js_space).len();
                if spaces == 0 {
                    ok = false;
                    break;
                }
                at += spaces;
            }
            if !line[at..].starts_with(word) {
                ok = false;
                break;
            }
            at += word.len();
        }
        if ok {
            return Some(&line[start..at]);
        }
    }
    None
}

fn whitespace_normalized(text: &Text, find: &str, visit: &mut Visit) -> Outcome {
    let wanted = collapse(find);
    let lines = &text.lines;
    let words: Vec<&str> = {
        let trimmed = js_trim(find);
        if trimmed.is_empty() {
            vec![""]
        } else {
            trimmed
                .split(is_js_space)
                .filter(|word| !word.is_empty())
                .collect()
        }
    };
    for line in lines {
        let normalized = collapse(line);
        if normalized == wanted {
            if let Some(outcome) = visit(line) {
                return Some(outcome);
            }
        } else if normalized.contains(wanted.as_str()) {
            if let Some(found) = words_match(line, &words) {
                if let Some(outcome) = visit(found) {
                    return Some(outcome);
                }
            }
        }
    }
    let count = find.split('\n').count();
    if count > 1 {
        let last = lines.len().checked_sub(count)?;
        for i in 0..=last {
            let block = text.lines_from(i, count);
            if collapse(block) == wanted {
                if let Some(outcome) = visit(block) {
                    return Some(outcome);
                }
            }
        }
    }
    None
}

fn leading(line: &str) -> usize {
    line.chars().take_while(|c| is_js_space(*c)).count()
}

fn dedent(text: &str) -> String {
    let lines: Vec<&str> = text.split('\n').collect();
    let Some(least) = lines
        .iter()
        .filter(|line| !js_trim(line).is_empty())
        .map(|line| leading(line))
        .min()
    else {
        return text.to_string();
    };
    lines
        .iter()
        .map(|line| {
            if js_trim(line).is_empty() {
                *line
            } else {
                let at = line
                    .char_indices()
                    .nth(least)
                    .map_or(line.len(), |(index, _)| index);
                &line[at..]
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn indentation_flexible(text: &Text, find: &str, visit: &mut Visit) -> Outcome {
    let wanted = dedent(find);
    let lines = &text.lines;
    let count = find.split('\n').count();
    let last = lines.len().checked_sub(count)?;
    for i in 0..=last {
        let block = text.lines_from(i, count);
        if dedent(block) == wanted {
            if let Some(outcome) = visit(block) {
                return Some(outcome);
            }
        }
    }
    None
}

fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            let mapped = match chars.peek() {
                Some('n') => Some('\n'),
                Some('t') => Some('\t'),
                Some('r') => Some('\r'),
                Some(next @ ('\'' | '"' | '`' | '\\' | '\n' | '$')) => Some(*next),
                _ => None,
            };
            if let Some(mapped) = mapped {
                out.push(mapped);
                chars.next();
                continue;
            }
        }
        out.push(c);
    }
    out
}

fn escape_normalized(text: &Text, find: &str, visit: &mut Visit) -> Outcome {
    let wanted = unescape(find);
    if locate(text.content, &wanted).is_some() {
        if let Some(outcome) = visit(&wanted) {
            return Some(outcome);
        }
    }
    let lines = &text.lines;
    let count = wanted.split('\n').count();
    let last = lines.len().checked_sub(count)?;
    for i in 0..=last {
        let block = text.lines_from(i, count);
        if unescape(block) == wanted {
            if let Some(outcome) = visit(block) {
                return Some(outcome);
            }
        }
    }
    None
}

fn multi_occurrence(text: &Text, find: &str, visit: &mut Visit) -> Outcome {
    for _ in memmem::find_iter(text.content.as_bytes(), find.as_bytes()) {
        if let Some(outcome) = visit(find) {
            return Some(outcome);
        }
    }
    None
}

fn trimmed_boundary(text: &Text, find: &str, visit: &mut Visit) -> Outcome {
    let wanted = js_trim(find);
    if wanted == find {
        return None;
    }
    if locate(text.content, wanted).is_some() {
        if let Some(outcome) = visit(wanted) {
            return Some(outcome);
        }
    }
    let lines = &text.lines;
    let count = find.split('\n').count();
    let last = lines.len().checked_sub(count)?;
    for i in 0..=last {
        let block = text.lines_from(i, count);
        if js_trim(block) == wanted {
            if let Some(outcome) = visit(block) {
                return Some(outcome);
            }
        }
    }
    None
}

fn context_aware(text: &Text, find: &str, visit: &mut Visit) -> Outcome {
    if find.split('\n').count() < 3 {
        return None;
    }
    let search = without_trailing_empty(find);
    let lines = &text.lines;
    let first = js_trim(search[0]);
    let last = js_trim(search[search.len() - 1]);
    for i in 0..lines.len() {
        if text.trimmed[i] != first {
            continue;
        }
        let Some(j) = (i + 2..lines.len()).find(|&j| text.trimmed[j] == last) else {
            continue;
        };
        if j - i + 1 != search.len() {
            continue;
        }
        let pairs = text.trimmed[i + 1..j]
            .iter()
            .zip(&search[1..search.len() - 1])
            .map(|(have, want)| (*have, js_trim(want)))
            .filter(|(have, want)| !have.is_empty() || !want.is_empty());
        let (matching, total) = pairs.fold((0, 0), |(matching, total), (have, want)| {
            (matching + usize::from(have == want), total + 1)
        });
        if total == 0 || matching as f64 / total as f64 >= 0.5 {
            if let Some(outcome) = visit(text.block(i, j)) {
                return Some(outcome);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_with_the_fuzzy_passes() {
        assert_eq!(replace("a\n  b\nc", "b", "x", false).unwrap(), "a\n  x\nc");
        assert_eq!(
            replace(
                "fn a() {\n    one();\n}\n",
                "fn a() {\n  one();\n}",
                "done",
                false
            )
            .unwrap(),
            "done\n"
        );
        assert_eq!(replace("x x", "x", "$&$&", true).unwrap(), "xx xx");
        assert_eq!(replace("x x", "x", "y", false).unwrap_err(), MULTIPLE);
        assert_eq!(replace("abc", "zzz", "y", false).unwrap_err(), NOT_FOUND);
        assert_eq!(levenshtein("kitten", "sitting"), 3);
    }
}
