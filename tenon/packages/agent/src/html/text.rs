use std::collections::HashMap;

use html5ever::data::{C1_REPLACEMENTS, NAMED_ENTITIES};
use tenon_engine::json::js_trim;

const SKIPPED: [&str; 6] = ["script", "style", "noscript", "iframe", "object", "embed"];
const RAW: [&str; 3] = ["script", "style", "title"];
const VOIDS: [&str; 19] = [
    "area", "base", "basefont", "br", "col", "command", "embed", "frame", "hr", "img", "input",
    "isindex", "keygen", "link", "meta", "param", "source", "track", "wbr",
];
const FOREIGN: [&str; 2] = ["math", "svg"];
const INTEGRATION: [&str; 9] = [
    "mi",
    "mo",
    "mn",
    "ms",
    "mtext",
    "annotation-xml",
    "foreignobject",
    "desc",
    "title",
];
const FORM: &[&str] = &[
    "input", "option", "optgroup", "select", "button", "datalist", "textarea",
];

fn closed_by(name: &str) -> &'static [&'static str] {
    match name {
        "tr" => &["tr", "th", "td"],
        "th" => &["th"],
        "td" => &["thead", "th", "td"],
        "body" => &["head", "link", "script"],
        "li" => &["li"],
        "select" | "input" | "output" | "button" | "datalist" | "textarea" => FORM,
        "option" => &["option"],
        "optgroup" => &["optgroup", "option"],
        "dd" | "dt" => &["dd", "dt"],
        "rt" | "rp" => &["rt", "rp"],
        "tbody" | "tfoot" => &["thead", "tbody"],
        "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "address" | "article" | "aside"
        | "blockquote" | "details" | "div" | "dl" | "fieldset" | "figcaption" | "figure"
        | "footer" | "form" | "header" | "hr" | "main" | "nav" | "ol" | "pre" | "section"
        | "table" | "ul" => &["p"],
        _ => &[],
    }
}

fn is_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\n' | b'\t' | 0x0c | b'\r')
}

fn ends_tag(byte: u8) -> bool {
    matches!(byte, b'/' | b'>') || is_space(byte)
}

fn code_point(value: u32) -> char {
    match value {
        0 => char::REPLACEMENT_CHARACTER,
        0x80..=0x9f => C1_REPLACEMENTS[value as usize - 0x80]
            .or(char::from_u32(value))
            .unwrap_or(char::REPLACEMENT_CHARACTER),
        _ => char::from_u32(value).unwrap_or(char::REPLACEMENT_CHARACTER),
    }
}

fn numeric(text: &str) -> Option<(char, usize)> {
    let (radix, start) = match text.as_bytes().first()? {
        b'x' | b'X' => (16, 1),
        _ => (10, 0),
    };
    let digits = text[start..]
        .chars()
        .map_while(|letter| letter.to_digit(radix));
    let (value, count) = digits.fold((0_u32, 0), |(value, count), digit| {
        let value = value.saturating_mul(radix).saturating_add(digit);
        (value, count + 1)
    });
    let end = start + count;
    let closed = usize::from(text[end..].starts_with(';'));
    (count > 0).then(|| (code_point(value), end + closed))
}

fn named(text: &str) -> Option<((u32, u32), usize)> {
    let mut found = None;
    for (at, letter) in text.char_indices() {
        let end = at + letter.len_utf8();
        let Some(points) = NAMED_ENTITIES.get(&text[..end]) else {
            break;
        };
        if points.0 != 0 {
            found = Some((*points, end));
        }
    }
    found
}

fn decode(text: &str, out: &mut String) {
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at + 1..];
        if let Some(number) = rest.strip_prefix('#') {
            match numeric(number) {
                Some((letter, size)) => {
                    out.push(letter);
                    rest = &number[size..];
                }
                None => out.push('&'),
            }
            continue;
        }
        match named(rest) {
            Some(((first, second), size)) => {
                out.extend(char::from_u32(first));
                out.extend(char::from_u32(second).filter(|_| second != 0));
                rest = &rest[size..];
            }
            None => out.push('&'),
        }
    }
    out.push_str(rest);
}

enum Tag {
    Open { at: usize, closes_itself: bool },
    Unfinished,
}

#[derive(Default)]
struct Reader {
    open: Vec<String>,
    counts: HashMap<String, usize>,
    foreign: Vec<bool>,
    skipped: usize,
    text: String,
}

impl Reader {
    fn say(&mut self, text: &str) {
        if self.skipped == 0 {
            decode(text, &mut self.text);
        }
    }

    fn pop(&mut self) {
        let last = self.open.pop();
        if let Some(count) = last.and_then(|last| self.counts.get_mut(&last)) {
            *count -= 1;
        }
    }

    fn closed(&mut self) {
        self.skipped = self.skipped.saturating_sub(1);
    }

    fn start(&mut self, name: &str) {
        let closes = closed_by(name);
        while self
            .open
            .last()
            .is_some_and(|last| closes.contains(&last.as_str()))
        {
            self.pop();
            self.closed();
        }
        if VOIDS.contains(&name) {
            return;
        }
        self.open.push(name.to_owned());
        *self.counts.entry(name.to_owned()).or_default() += 1;
        if FOREIGN.contains(&name) {
            self.foreign.push(true);
        } else if INTEGRATION.contains(&name) {
            self.foreign.push(false);
        }
    }

    fn started(&mut self, name: &str, closes_itself: bool) {
        if self.skipped > 0 || SKIPPED.contains(&name) {
            self.skipped += 1;
        }
        if VOIDS.contains(&name) {
            self.closed();
        } else if closes_itself && self.foreign.last() == Some(&true) {
            self.pop();
            self.closed();
        }
    }

    fn end(&mut self, name: &str) {
        if FOREIGN.contains(&name) || INTEGRATION.contains(&name) {
            self.foreign.pop();
        }
        if VOIDS.contains(&name) || self.counts.get(name).is_none_or(|count| *count == 0) {
            return;
        }
        while let Some(found) = self.open.last().map(|last| last == name) {
            self.pop();
            self.closed();
            if found {
                break;
            }
        }
    }
}

fn find(bytes: &[u8], from: usize, wanted: u8) -> Option<usize> {
    let rest = bytes.get(from..)?;
    Some(from + rest.iter().position(|byte| *byte == wanted)?)
}

fn past(bytes: &[u8], from: usize, skipped: impl Fn(u8) -> bool) -> usize {
    let rest = bytes.get(from..).unwrap_or_default();
    from + rest.iter().take_while(|byte| skipped(**byte)).count()
}

fn tag_end(bytes: &[u8], mut at: usize) -> Tag {
    loop {
        at = past(bytes, at, is_space);
        match bytes.get(at) {
            None => return Tag::Unfinished,
            Some(b'>') => {
                return Tag::Open {
                    at,
                    closes_itself: false,
                }
            }
            Some(b'/') => {
                at = past(bytes, at + 1, is_space);
                if bytes.get(at) == Some(&b'>') {
                    return Tag::Open {
                        at,
                        closes_itself: true,
                    };
                }
                continue;
            }
            Some(_) => at = past(bytes, at + 1, |byte| byte != b'=' && !ends_tag(byte)),
        }
        at = past(bytes, at, is_space);
        if bytes.get(at) != Some(&b'=') {
            continue;
        }
        at = past(bytes, at + 1, is_space);
        at = match bytes.get(at) {
            Some(mark @ (b'"' | b'\'')) => match find(bytes, at + 1, *mark) {
                Some(end) => end + 1,
                None => return Tag::Unfinished,
            },
            _ => past(bytes, at, |byte| byte != b'>' && !is_space(byte)),
        };
    }
}

fn raw_end(html: &str, from: usize, name: &str) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut from = from;
    while let Some(at) = find(bytes, from, b'<') {
        let end = at + 2 + name.len();
        let close = bytes.get(at + 1) == Some(&b'/')
            && bytes
                .get(at + 2..end)
                .is_some_and(|found| found.eq_ignore_ascii_case(name.as_bytes()));
        if close
            && bytes
                .get(end)
                .is_some_and(|byte| *byte == b'>' || is_space(*byte))
        {
            return Some(at);
        }
        from = at + 1;
    }
    None
}

fn declaration_end(html: &str, start: usize) -> Result<Option<usize>, ()> {
    let bytes = html.as_bytes();
    let rest = &html[start..];
    let ending = |from: usize| find(bytes, from, b'>').map(Some).ok_or(());
    if rest.starts_with("--") {
        return Ok(rest.find("-->").map(|at| start + at + 2));
    }
    if let Some(data) = rest.strip_prefix("[CDATA[") {
        return Ok(data.find("]]>").map(|at| start + 7 + at + 2));
    }
    match bytes.get(start) {
        None => Err(()),
        Some(b'[') => {
            let wanted = "CDATA[".bytes().zip(&bytes[start + 1..]);
            let same = wanted.take_while(|(left, right)| left == *right).count();
            ending(start + 1 + same)
        }
        Some(b'-') => ending(start + 2),
        Some(_) => ending(start + 1),
    }
}

enum Step {
    Go(usize),
    Raw { from: usize, end: usize },
    Drop,
    Keep(usize),
}

fn go(end: Option<usize>, otherwise: Step) -> Step {
    end.map_or(otherwise, |end| Step::Go(end + 1))
}

impl Reader {
    fn special(&mut self, html: &str, tag: usize) -> Step {
        let start = tag + 2;
        let end = if html.as_bytes()[tag + 1] == b'!' {
            declaration_end(html, start)
        } else {
            find(html.as_bytes(), start, b'>').map(Some).ok_or(())
        };
        match end {
            Ok(end) => go(end, Step::Drop),
            Err(()) => Step::Keep(start),
        }
    }

    fn closing(&mut self, html: &str, name: usize) -> Step {
        let bytes = html.as_bytes();
        if !bytes[name].is_ascii_alphabetic() {
            return go(find(bytes, name, b'>'), Step::Keep(name));
        }
        let end = past(bytes, name, |byte| byte != b'>' && !is_space(byte));
        if end == html.len() {
            return Step::Drop;
        }
        self.end(&html[name..end].to_lowercase());
        let last = html.char_indices().next_back().map_or(0, |(at, _)| at);
        go(find(bytes, end, b'>'), Step::Keep(last))
    }

    fn opening(&mut self, html: &str, start: usize) -> Step {
        let bytes = html.as_bytes();
        let end = past(bytes, start, |byte| !ends_tag(byte));
        let name = html[start..end].to_lowercase();
        if end == html.len() {
            let raw = RAW.iter().any(|raw| raw.starts_with(name.as_str()));
            return if raw { Step::Keep(start) } else { Step::Drop };
        }
        self.start(&name);
        let Tag::Open { at, closes_itself } = tag_end(bytes, end) else {
            return Step::Drop;
        };
        self.started(&name, closes_itself);
        if closes_itself || !RAW.contains(&name.as_str()) {
            return Step::Go(at + 1);
        }
        match raw_end(html, at + 1, &name) {
            Some(end) => Step::Raw { from: at + 1, end },
            None => Step::Keep(at + 1),
        }
    }
}

pub fn to_text(html: &str) -> String {
    let bytes = html.as_bytes();
    let mut reader = Reader::default();
    let mut said = 0;
    let mut at = 0;
    while let Some(tag) = find(bytes, at, b'<') {
        let next = bytes.get(tag + 1).copied().unwrap_or_default();
        let name = past(bytes, tag + 2, is_space);
        let step = match next {
            b'!' | b'?' => {
                reader.say(&html[said..tag]);
                reader.special(html, tag)
            }
            b'/' if bytes.get(name).is_some_and(|byte| *byte != b'>') => {
                reader.say(&html[said..tag]);
                reader.closing(html, name)
            }
            _ if next.is_ascii_alphabetic() => {
                reader.say(&html[said..tag]);
                reader.opening(html, tag + 1)
            }
            _ => {
                at = tag + 1;
                continue;
            }
        };
        (said, at) = match step {
            Step::Go(end) => (end, end),
            Step::Raw { from, end } => (from, end),
            Step::Keep(from) => (from, html.len()),
            Step::Drop => (html.len(), html.len()),
        };
    }
    reader.say(&html[said..]);
    js_trim(&reader.text).to_owned()
}
