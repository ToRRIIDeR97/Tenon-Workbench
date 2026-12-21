use std::collections::HashSet;

use crate::json::is_js_space;

const TICK: u16 = b'`' as u16;
const TILDE: u16 = b'~' as u16;
const NEWLINE: u16 = b'\n' as u16;
const OPEN: u16 = b'[' as u16;
const CLOSE: u16 = b']' as u16;
const BACKSLASH: u16 = b'\\' as u16;
const SLASH: u16 = b'/' as u16;
const PIPE: u16 = b'|' as u16;
const HASH: u16 = b'#' as u16;
const CARET: u16 = b'^' as u16;
const DASH: u16 = b'-' as u16;
const SPACE: u16 = b' ' as u16;
const ELLIPSIS: u16 = 0x2026;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Link {
    pub index: usize,
    pub length: usize,
    pub reference: (usize, usize),
}

#[derive(Clone, Copy)]
enum Found {
    Skipped,
    Link(Link),
}

pub(crate) fn space(unit: u16) -> bool {
    if unit < 0x80 {
        return matches!(unit, 0x09..=0x0D | 0x20);
    }
    char::from_u32(unit as u32).is_some_and(is_js_space)
}

fn fence(body: &[u16], at: usize, mark: u16) -> Option<usize> {
    let three = [mark, mark, mark];
    if body.get(at..at + 3)? != three {
        return None;
    }
    body[at + 3..]
        .windows(3)
        .position(|window| window == three)
        .map(|offset| at + 3 + offset + 3)
}

fn inline(body: &[u16], at: usize) -> Option<usize> {
    let run = body[at..].iter().take_while(|unit| **unit == TICK).count();
    if run == 0 {
        return None;
    }
    let content = at + run;
    let stop = content
        + body[content..]
            .iter()
            .take_while(|unit| **unit != TICK && **unit != NEWLINE)
            .count();
    if body.get(stop) == Some(&TICK) {
        return Some(
            stop + body[stop..]
                .iter()
                .take_while(|unit| **unit == TICK)
                .count(),
        );
    }
    (run > 1).then_some(content)
}

fn brackets(body: &[u16], at: usize) -> Option<(usize, usize)> {
    if body.get(at..at + 2)? != [OPEN, OPEN] {
        return None;
    }
    let start = at + 2;
    let stop = start
        + body[start..]
            .iter()
            .take_while(|unit| !matches!(**unit, OPEN | CLOSE | NEWLINE))
            .count();
    (stop > start && body.get(stop..stop + 2)? == [CLOSE, CLOSE]).then_some((start, stop))
}

fn next(body: &[u16], at: usize) -> Option<(usize, Found)> {
    if let Some(end) = fence(body, at, TICK)
        .or_else(|| fence(body, at, TILDE))
        .or_else(|| inline(body, at))
    {
        return Some((end, Found::Skipped));
    }
    if body[at] == BACKSLASH {
        if let Some((_, stop)) = brackets(body, at + 1) {
            return Some((stop + 2, Found::Skipped));
        }
    }
    brackets(body, at).map(|(start, stop)| {
        (
            stop + 2,
            Found::Link(Link {
                index: at,
                length: stop + 2 - at,
                reference: (start, stop),
            }),
        )
    })
}

fn scan(body: &[u16]) -> Vec<(usize, usize, Found)> {
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(offset) = body[at..]
        .iter()
        .position(|unit| matches!(*unit, TICK | TILDE | BACKSLASH | OPEN))
    {
        at += offset;
        match next(body, at) {
            Some((end, item)) => {
                found.push((at, end, item));
                at = end;
            }
            None => at += 1,
        }
    }
    found
}

pub fn links(body: &[u16]) -> Vec<Link> {
    scan(body)
        .into_iter()
        .filter_map(|(_, _, item)| match item {
            Found::Link(link) => Some(link),
            Found::Skipped => None,
        })
        .collect()
}

fn trim(value: &[u16]) -> &[u16] {
    let start = value
        .iter()
        .position(|unit| !space(*unit))
        .unwrap_or(value.len());
    let end = value
        .iter()
        .rposition(|unit| !space(*unit))
        .map_or(start, |last| last + 1);
    &value[start..end.max(start)]
}

fn collapse(value: &[u16], with: u16) -> Vec<u16> {
    let mut out = Vec::with_capacity(value.len());
    let mut inside = false;
    for unit in value {
        if space(*unit) {
            if !inside {
                out.push(with);
            }
            inside = true;
        } else {
            out.push(*unit);
            inside = false;
        }
    }
    out
}

pub(crate) fn lowercase(value: &[u16]) -> Vec<u16> {
    if value.iter().all(|unit| *unit < 0x80) {
        return value
            .iter()
            .map(|unit| (*unit as u8).to_ascii_lowercase() as u16)
            .collect();
    }
    let mut out = Vec::with_capacity(value.len());
    let mut run = String::new();
    for decoded in char::decode_utf16(value.iter().copied()) {
        match decoded {
            Ok(c) => run.push(c),
            Err(error) => {
                out.extend(run.to_lowercase().encode_utf16());
                run.clear();
                out.push(error.unpaired_surrogate());
            }
        }
    }
    out.extend(run.to_lowercase().encode_utf16());
    out
}

pub fn normalize(value: &[u16]) -> Vec<u16> {
    let mut value: Vec<u16> = trim(value)
        .iter()
        .map(|unit| if *unit == BACKSLASH { SLASH } else { *unit })
        .collect();
    if let [.., dot, m, d] = value[..] {
        if dot == b'.' as u16 && matches!(m, 0x6D | 0x4D) && matches!(d, 0x64 | 0x44) {
            value.truncate(value.len() - 3);
        }
    }
    lowercase(&collapse(&value, DASH))
}

struct Reference<'a> {
    target: &'a [u16],
    suffix: &'a [u16],
    alias: Option<&'a [u16]>,
}

fn split(reference: &[u16]) -> Reference<'_> {
    let mut parts = reference.splitn(3, |unit| *unit == PIPE);
    let target = parts.next().unwrap_or_default();
    let alias = parts.next();
    let anchor = target.iter().position(|unit| matches!(*unit, HASH | CARET));
    let (target, suffix) = match anchor {
        Some(at) => target.split_at(at),
        None => (target, &target[target.len()..]),
    };
    Reference {
        target,
        suffix,
        alias,
    }
}

pub fn target_key(reference: &[u16]) -> Vec<u16> {
    normalize(split(reference).target)
}

pub fn page_keys(path: &[u16], title: &[u16]) -> Vec<Vec<u16>> {
    let path = normalize(path);
    let last = path
        .rsplit(|unit| *unit == SLASH)
        .next()
        .unwrap_or_default()
        .to_vec();
    let mut keys: Vec<Vec<u16>> = Vec::new();
    for key in [normalize(title), path.clone(), last] {
        if !key.is_empty() && !keys.contains(&key) {
            keys.push(key);
        }
    }
    keys
}

pub fn links_to(body: &[u16], keys: &HashSet<Vec<u16>>) -> Option<usize> {
    links(body)
        .into_iter()
        .find(|link| keys.contains(&target_key(&body[link.reference.0..link.reference.1])))
        .map(|link| link.index)
}

pub fn rewrite(
    body: &[u16],
    keys: &HashSet<Vec<u16>>,
    target: &[u16],
) -> Option<(Vec<u16>, usize)> {
    let mut out = Vec::with_capacity(body.len());
    let mut copied = 0;
    let mut count = 0;
    for (_, _, item) in scan(body) {
        let Found::Link(link) = item else { continue };
        let reference = &body[link.reference.0..link.reference.1];
        if !keys.contains(&target_key(reference)) {
            continue;
        }
        let parts = split(reference);
        out.extend_from_slice(&body[copied..link.index]);
        out.extend_from_slice(&[OPEN, OPEN]);
        out.extend_from_slice(target);
        out.extend_from_slice(parts.suffix);
        if let Some(alias) = parts.alias {
            out.push(PIPE);
            out.extend_from_slice(alias);
        }
        out.extend_from_slice(&[CLOSE, CLOSE]);
        copied = link.index + link.length;
        count += 1;
    }
    if count == 0 {
        return None;
    }
    out.extend_from_slice(&body[copied..]);
    Some((out, count))
}

fn js_slice(length: usize, start: i64, end: i64) -> (usize, usize) {
    let clamp = |value: i64| -> usize {
        if value < 0 {
            (length as i64 + value).max(0) as usize
        } else {
            (value as usize).min(length)
        }
    };
    let (start, end) = (clamp(start), clamp(end));
    (start, end.max(start))
}

pub fn snippet(text: &[u16], index: i64, length: i64, radius: i64) -> Vec<u16> {
    let size = text.len() as i64;
    let start = (index - radius).max(0);
    let end = (index + length + radius).min(size);
    let (from, to) = js_slice(text.len(), start, end);
    compact(&text[from..to], start > 0, end < size)
}

pub fn compact(window: &[u16], before: bool, after: bool) -> Vec<u16> {
    let mut out = Vec::with_capacity(window.len() + 2);
    if before {
        out.push(ELLIPSIS);
    }
    let base = out.len();
    let mut gap = false;
    for unit in window {
        if space(*unit) {
            gap = true;
            continue;
        }
        if gap && out.len() > base {
            out.push(SPACE);
        }
        gap = false;
        out.push(*unit);
    }
    if after {
        out.push(ELLIPSIS);
    }
    out
}

pub fn backlinks(body: &[u16], radius: i64) -> Vec<(Vec<u16>, Vec<u16>)> {
    let mut seen: HashSet<Vec<u16>> = HashSet::new();
    let mut found = Vec::new();
    for link in links(body) {
        let key = target_key(&body[link.reference.0..link.reference.1]);
        if seen.contains(&key) {
            continue;
        }
        seen.insert(key.clone());
        let around = snippet(body, link.index as i64, link.length as i64, radius);
        found.push((key, around));
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn units(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    fn text(units: &[u16]) -> String {
        String::from_utf16(units).unwrap()
    }

    fn keys(page: (&str, &str)) -> HashSet<Vec<u16>> {
        page_keys(&units(page.0), &units(page.1))
            .into_iter()
            .collect()
    }

    #[test]
    fn finds_links_outside_code() {
        let plan = keys(("Plan.md", "Plan"));
        let at = |body: &str| links_to(&units(body), &plan).map_or(-1, |index| index as i64);
        assert_eq!(at("See [[Plan]]"), 4);
        assert_eq!(at("`[[Plan]]`"), -1);
        assert_eq!(at("```\n[[Plan]]\n```"), -1);
        assert_eq!(at("```\n[[Plan]]\n```\nthen [[Plan]]"), 22);
        assert_eq!(at("\\[[Plan]]"), -1);
        assert_eq!(at("``x [[Plan]]"), 4);
        assert_eq!(at("`x\n[[Plan]]"), 3);
        assert_eq!(at("[[Plan^abc123]]"), 0);
    }

    #[test]
    fn normalizes_like_javascript() {
        assert_eq!(
            text(&normalize(&units("  Acme API\\Auth Redesign.MD \u{FEFF}"))),
            "acme-api/auth-redesign"
        );
        assert_eq!(text(&normalize(&units("ΟΔΟΣ"))), "οδος");
        assert_eq!(text(&normalize(&units("a\u{0085}b"))), "a\u{0085}b");
        assert_eq!(text(&normalize(&units("İ"))), "i\u{307}");
    }

    #[test]
    fn page_keys_are_unique_and_ordered() {
        let found: Vec<String> =
            page_keys(&units("Acme API/Auth Redesign.md"), &units("Auth redesign"))
                .iter()
                .map(|key| text(key))
                .collect();
        assert_eq!(found, ["auth-redesign", "acme-api/auth-redesign"]);
    }

    #[test]
    fn rewrites_links_keeping_anchors_and_aliases() {
        let plan = keys(("Plan.md", "Plan"));
        let body = units("[[Plan]], [[plan#Goals]], [[Plan|our plan|x]], [[Other]], `[[Plan]]`");
        let (next, count) = rewrite(&body, &plan, &units("Roadmap")).unwrap();
        assert_eq!(count, 3);
        assert_eq!(
            text(&next),
            "[[Roadmap]], [[Roadmap#Goals]], [[Roadmap|our plan]], [[Other]], `[[Plan]]`"
        );
        assert!(rewrite(&units("no links"), &plan, &units("X")).is_none());
    }

    #[test]
    fn snippets_count_utf16_units() {
        let body = units(&format!("{}[[Plan]] tail", "😀".repeat(40)));
        let link = links(&body)[0];
        assert_eq!(link.index, 80);
        let around = snippet(&body, link.index as i64, link.length as i64, 61);
        assert_eq!(around[0], ELLIPSIS);
        assert!(char::decode_utf16(around[1..2].iter().copied())
            .next()
            .unwrap()
            .is_err());
        assert_eq!(
            text(&snippet(&units("short needle text"), 6, 6, 40)),
            "short needle text"
        );
    }
}
