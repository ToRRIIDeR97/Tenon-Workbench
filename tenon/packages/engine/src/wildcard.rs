#[derive(Clone, Copy, PartialEq)]
enum Token {
    Lit(u16),
    Any,
    Star,
}

const SLASH: u16 = b'/' as u16;
const BACKSLASH: u16 = b'\\' as u16;

fn units(text: &str, fold: bool) -> Vec<u16> {
    text.encode_utf16()
        .map(|unit| if unit == BACKSLASH { SLASH } else { unit })
        .map(|unit| if fold { canonical(unit) } else { unit })
        .collect()
}

fn canonical(unit: u16) -> u16 {
    let Some(ch) = char::from_u32(unit as u32) else {
        return unit;
    };
    let mut upper = ch.to_uppercase();
    let (Some(first), None) = (upper.next(), upper.next()) else {
        return unit;
    };
    if first.len_utf16() != 1 || (unit >= 128 && (first as u32) < 128) {
        return unit;
    }
    first as u32 as u16
}

fn tokens(pattern: &[u16]) -> Vec<Token> {
    let star = b'*' as u16;
    let ask = b'?' as u16;
    let open = b'[' as u16;
    let close = b']' as u16;
    let mut out = Vec::with_capacity(pattern.len());
    let mut i = 0;
    while i < pattern.len() {
        let unit = pattern[i];
        if unit == open && i + 2 < pattern.len() && pattern[i + 2] == close && (pattern[i + 1] == star || pattern[i + 1] == ask) {
            out.push(Token::Lit(pattern[i + 1]));
            i += 3;
            continue;
        }
        out.push(if unit == star {
            Token::Star
        } else if unit == ask {
            Token::Any
        } else {
            Token::Lit(unit)
        });
        i += 1;
    }
    out
}

fn glob(input: &[u16], pattern: &[Token]) -> bool {
    let (mut i, mut p) = (0, 0);
    let mut back: Option<(usize, usize)> = None;
    while i < input.len() {
        match pattern.get(p) {
            Some(Token::Star) => {
                back = Some((p, i));
                p += 1;
            }
            Some(Token::Any) => {
                i += 1;
                p += 1;
            }
            Some(Token::Lit(unit)) if *unit == input[i] => {
                i += 1;
                p += 1;
            }
            _ => match back {
                Some((star, from)) => {
                    p = star + 1;
                    i = from + 1;
                    back = Some((star, from + 1));
                }
                None => return false,
            },
        }
    }
    pattern[p..].iter().all(|token| *token == Token::Star)
}

pub struct Pattern {
    tokens: Vec<Token>,
    optional: bool,
}

impl Pattern {
    pub fn new(pattern: &str, fold: bool) -> Pattern {
        let tokens = tokens(&units(pattern, fold));
        let optional = tokens.len() >= 2 && tokens[tokens.len() - 2..] == [Token::Lit(b' ' as u16), Token::Star];
        Pattern { tokens, optional }
    }

    fn test(&self, input: &[u16]) -> bool {
        glob(input, &self.tokens) || (self.optional && glob(input, &self.tokens[..self.tokens.len() - 2]))
    }
}

pub fn matches(input: &str, pattern: &str, fold: bool) -> bool {
    Pattern::new(pattern, fold).test(&units(input, fold))
}

pub fn last_rule(permission: &str, pattern: &str, permissions: &[String], patterns: &[String], fold: bool) -> Option<usize> {
    let permission = units(permission, fold);
    let pattern = units(pattern, fold);
    (0..permissions.len().min(patterns.len())).rev().find(|&index| {
        Pattern::new(&permissions[index], fold).test(&permission) && Pattern::new(&patterns[index], fold).test(&pattern)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globs() {
        assert!(matches("git status", "git *", false));
        assert!(matches("git", "git *", false));
        assert!(!matches("gitx", "git *", false));
        assert!(matches("cat a.txt", "cat ?.txt", false));
        assert!(matches("rm *", "rm [*]", false));
        assert!(!matches("rm -rf /", "rm [*]", false));
        assert!(matches("echo [*]", "echo [[*]]", false));
        assert!(!matches("echo [x]", "echo [[*]]", false));
        assert!(matches("a\\b", "a/b", false));
        assert!(matches("line\nnext", "line*", false));
        assert!(matches("GIT", "git", true));
        assert!(!matches("GIT", "git", false));
        assert!(matches("abcbd", "a*b?", false));
    }

    #[test]
    fn last() {
        let permissions = vec!["*".to_string(), "bash".to_string(), "edit".to_string()];
        let patterns = vec!["*".to_string(), "git *".to_string(), "*".to_string()];
        assert_eq!(last_rule("bash", "git log", &permissions, &patterns, false), Some(1));
        assert_eq!(last_rule("bash", "ls", &permissions, &patterns, false), Some(0));
        assert_eq!(last_rule("bash", "ls", &[], &[], false), None);
    }
}
