use std::cmp::Ordering;
use std::sync::OnceLock;

use unicode_normalization::char::canonical_combining_class;
use unicode_normalization::UnicodeNormalization;

const PUNCTUATION: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~";
const SPACE: u8 = 0;
const SYMBOL: u8 = 1;
const CURRENCY: u8 = 2;
const DIGIT: u8 = 3;
const LETTER: u8 = 4;

#[derive(Debug, Clone, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Key {
    primary: Vec<(u8, u32)>,
    secondary: Vec<u32>,
    tertiary: Vec<u32>,
}

fn ignorable(c: char) -> bool {
    (c.is_control() && !c.is_whitespace())
        || matches!(
            c,
            '\u{ad}'
                | '\u{61c}'
                | '\u{180e}'
                | '\u{200b}'..='\u{200f}'
                | '\u{202a}'..='\u{202e}'
                | '\u{2060}'..='\u{2064}'
                | '\u{2066}'..='\u{2069}'
                | '\u{feff}'
        )
}

fn currency(c: char) -> bool {
    matches!(
        c,
        '$' | '\u{a2}'..='\u{a5}'
            | '\u{58f}'
            | '\u{60b}'
            | '\u{9f2}'..='\u{9f3}'
            | '\u{e3f}'
            | '\u{17db}'
            | '\u{20a0}'..='\u{20cf}'
            | '\u{fdfc}'
            | '\u{fe69}'
            | '\u{ff04}'
            | '\u{ffe0}'..='\u{ffe1}'
            | '\u{ffe5}'..='\u{ffe6}'
    )
}

fn digit(c: char) -> Option<u32> {
    match c {
        '0'..='9' => Some(c as u32 - '0' as u32),
        '\u{660}'..='\u{669}' => Some(c as u32 - 0x660),
        '\u{6f0}'..='\u{6f9}' => Some(c as u32 - 0x6f0),
        '\u{966}'..='\u{96f}' => Some(c as u32 - 0x966),
        '\u{ff10}'..='\u{ff19}' => Some(c as u32 - 0xff10),
        _ => None,
    }
}

fn primary(c: char) -> (u8, u32) {
    if c.is_whitespace() {
        return (SPACE, c as u32);
    }
    if let Some(at) = PUNCTUATION.find(c) {
        return (SYMBOL, at as u32);
    }
    if currency(c) {
        return (CURRENCY, c as u32);
    }
    if let Some(value) = digit(c) {
        return (DIGIT, value);
    }
    if c.is_numeric() {
        return (DIGIT, 10 + c as u32);
    }
    if ('\u{30a1}'..='\u{30f6}').contains(&c) {
        return (LETTER, c as u32 - 0x60);
    }
    if c.is_alphabetic() {
        let lower = c.to_lowercase().next().unwrap_or(c);
        return (LETTER, lower as u32);
    }
    (SYMBOL, 0x100 + c as u32)
}

fn expansion(c: char) -> Option<(&'static str, u32)> {
    Some(match c {
        '\u{e6}' | '\u{c6}' => ("ae", 0),
        '\u{153}' | '\u{152}' => ("oe", 0),
        '\u{df}' | '\u{1e9e}' => ("ss", 0),
        '\u{f8}' | '\u{d8}' => ("o", 0x338),
        '\u{111}' | '\u{110}' => ("d", 0x335),
        '\u{f0}' | '\u{d0}' => ("d", 0x336),
        '\u{142}' | '\u{141}' => ("l", 0x337),
        '\u{127}' | '\u{126}' => ("h", 0x335),
        '\u{167}' | '\u{166}' => ("t", 0x335),
        '\u{131}' => ("i", 0x307),
        _ => return None,
    })
}

const ACCENTS: [u32; 13] = [
    0x301, 0x300, 0x306, 0x302, 0x30c, 0x30a, 0x308, 0x30b, 0x303, 0x307, 0x327, 0x328, 0x304,
];

fn accent(c: char) -> u32 {
    match ACCENTS.iter().position(|mark| *mark == c as u32) {
        Some(at) => 2 + at as u32,
        None => 0x20 + c as u32,
    }
}

fn push(keys: &mut Key, c: char, original: char) {
    keys.primary.push(primary(c));
    keys.secondary.push(1);
    let upper = original.is_uppercase() || c.is_uppercase();
    keys.tertiary.push(u32::from(upper));
    keys.tertiary.push(original as u32);
}

impl Key {
    pub fn bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.primary.len() * 10 + self.tertiary.len() * 5 + 3);
        for (class, weight) in &self.primary {
            out.push(1);
            out.push(*class);
            out.extend_from_slice(&weight.to_be_bytes());
        }
        out.push(0);
        for level in [&self.secondary, &self.tertiary] {
            for weight in level {
                out.push(1);
                out.extend_from_slice(&weight.to_be_bytes());
            }
            out.push(0);
        }
        out
    }
}

pub fn key(text: &[u16]) -> Key {
    let decoded: String = char::decode_utf16(text.iter().copied())
        .map(|c| c.unwrap_or('\u{fffd}'))
        .collect();
    let mut keys = Key::default();
    let ranks = ascii_ranks();
    for original in decoded.chars() {
        if original.is_ascii() {
            let rank = ranks[original as usize];
            if rank != 0 {
                keys.primary
                    .push((((rank >> 24) - 1) as u8, rank & 0xff_ffff));
                keys.secondary.push(1);
                keys.tertiary.push(u32::from(original.is_ascii_uppercase()));
                keys.tertiary.push(original as u32);
            }
            continue;
        }
        for c in std::iter::once(original).nfkd() {
            if ignorable(c) {
                continue;
            }
            if canonical_combining_class(c) != 0 && !keys.primary.is_empty() {
                keys.secondary.push(accent(c));
                continue;
            }
            match expansion(c) {
                Some((letters, mark)) => {
                    for letter in letters.chars() {
                        push(&mut keys, letter, original);
                    }
                    if mark != 0 {
                        keys.secondary
                            .push(accent(char::from_u32(mark).unwrap_or(' ')));
                    }
                }
                None => push(&mut keys, c, original),
            }
        }
    }
    keys
}

pub fn compare(left: &[u16], right: &[u16]) -> Ordering {
    key(left).cmp(&key(right))
}

pub fn key_str(text: &str) -> Key {
    let units: Vec<u16> = text.encode_utf16().collect();
    key(&units)
}

fn ascii_ranks() -> &'static [u32; 128] {
    static RANKS: OnceLock<[u32; 128]> = OnceLock::new();
    RANKS.get_or_init(|| {
        let mut ranks = [0; 128];
        for (byte, rank) in ranks.iter_mut().enumerate() {
            let c = char::from(byte as u8);
            if !ignorable(c) {
                let (class, weight) = primary(c);
                *rank = ((u32::from(class) + 1) << 24) | weight;
            }
        }
        ranks
    })
}

fn ascii_compare(left: &[u8], right: &[u8]) -> Ordering {
    let same = left.iter().zip(right).take_while(|(a, b)| a == b).count();
    let (left, right) = (&left[same..], &right[same..]);
    let ranks = ascii_ranks();
    let shown = |byte: &&u8| ranks[usize::from(**byte)] != 0;
    let rank = |byte: &u8| ranks[usize::from(*byte)];
    let order = left
        .iter()
        .filter(shown)
        .map(rank)
        .cmp(right.iter().filter(shown).map(rank));
    if order != Ordering::Equal {
        return order;
    }
    let tertiary = |byte: &u8| (u32::from(byte.is_ascii_uppercase()), u32::from(*byte));
    left.iter()
        .filter(shown)
        .map(tertiary)
        .cmp(right.iter().filter(shown).map(tertiary))
}

pub fn compare_str(left: &str, right: &str) -> Ordering {
    if left.is_ascii() && right.is_ascii() {
        return ascii_compare(left.as_bytes(), right.as_bytes());
    }
    let left: Vec<u16> = left.encode_utf16().collect();
    let right: Vec<u16> = right.encode_utf16().collect();
    compare(&left, &right)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_bytes_order_like_keys() {
        let words = [
            "", "a", "A", "ab", "aB", "Ab", "é", "e", "f", "æ", "ae", "9", "10", "_x", "-x", "x y",
            "xy", "ß", "ss", "カ", "か", "Ω", "ω", "a\u{301}", "á", "😀", "ｆ",
        ];
        for left in words {
            for right in words {
                assert_eq!(
                    key_str(left).bytes().cmp(&key_str(right).bytes()),
                    key_str(left).cmp(&key_str(right)),
                    "{left} {right}"
                );
            }
        }
    }

    fn sorted(items: &[&str]) -> Vec<String> {
        let mut out: Vec<String> = items.iter().map(|item| item.to_string()).collect();
        out.sort_by(|left, right| compare_str(left, right));
        out
    }

    #[test]
    fn orders_like_the_root_collation() {
        let ascii: String = (32u8..127).map(char::from).collect();
        let chars: Vec<String> = ascii.chars().map(String::from).collect();
        let refs: Vec<&str> = chars.iter().map(String::as_str).collect();
        assert_eq!(
            sorted(&refs).concat(),
            " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789aAbBcCdDeEfFgGhHiIjJkKlLmMnNoOpPqQrRsStTuUvVwWxXyYzZ"
        );
        assert_eq!(
            sorted(&["b", "Á", "á", "A", "a"]),
            ["a", "A", "á", "Á", "b"]
        );
        assert_eq!(
            sorted(&["è", "é", "ä", "å", "b", "æ", "ad"]),
            ["å", "ä", "ad", "æ", "b", "é", "è"]
        );
        assert_eq!(sorted(&["な", "カa", "か"]), ["か", "カa", "な"]);
        assert_eq!(sorted(&["a", "ⅷ", "w"]), ["a", "ⅷ", "w"]);
        assert_eq!(compare_str("ab", "a\u{200b}b"), Ordering::Equal);
        for (left, right) in [
            ("a-b", "ab"),
            ("A", "a"),
            ("a\u{1}b", "ab"),
            ("Z9", "z10"),
            ("_x", "~x"),
            ("ab", "abc"),
        ] {
            let slow = key_str(left).cmp(&key_str(right));
            assert_eq!(compare_str(left, right), slow, "{left:?} {right:?}");
            assert_eq!(compare_str(right, left), slow.reverse());
        }
        assert_eq!(compare_str("a b", "ab"), Ordering::Less);
        assert_eq!(
            compare_str("2026-11-02T10:00:00.000Z", "2026-11-02T09:00:00.000Z"),
            Ordering::Greater
        );
    }
}
