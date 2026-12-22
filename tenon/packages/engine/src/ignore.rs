use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Token {
    Start,
    AnyStart,
    Char(u8),
    One,
    Star,
    Plus,
    Folders,
    SomeFolders,
    Rest,
    End,
    EndOrSlash,
}

struct Rule {
    negative: bool,
    tokens: Vec<Token>,
}

#[derive(Default)]
pub struct Ignore {
    rules: Vec<Rule>,
}

fn collapse_stars(body: &str) -> String {
    body.split('/')
        .map(|part| {
            if part.len() > 2 && part.bytes().all(|byte| byte == b'*') {
                "**"
            } else {
                part
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn compile(body: &str) -> Vec<Token> {
    let globstar = body
        .strip_prefix('/')
        .is_some_and(|rest| rest.len() > 1 && rest.bytes().all(|byte| byte == b'*'));
    let body = if globstar { "**" } else { body };
    let anchored = body.trim_end_matches('/').contains('/') || body.starts_with("//");
    let body = collapse_stars(body);
    let rooted = body.starts_with('/');
    let mut rest = body.strip_prefix('/').unwrap_or(&body);
    let mut floating = false;
    while let Some(next) = rest.strip_prefix("**/") {
        rest = next;
        floating = true;
    }
    let mut out = vec![if floating || !(rooted || anchored) {
        Token::AnyStart
    } else {
        Token::Start
    }];
    let bytes = rest.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        let tail = &bytes[at..];
        if tail == b"/**" {
            out.push(Token::Char(b'/'));
            out.push(Token::Rest);
            return out;
        }
        if tail.starts_with(b"/**/") {
            out.push(if tail.len() == 4 {
                Token::SomeFolders
            } else {
                Token::Folders
            });
            at += 3;
            continue;
        }
        if tail[0] == b'*' {
            let run = tail.iter().take_while(|byte| **byte == b'*').count();
            let segment = run == tail.len() && at > 0 && bytes[at - 1] == b'/';
            out.push(if segment { Token::Plus } else { Token::Star });
            at += run;
            continue;
        }
        out.push(match tail[0] {
            b'?' => Token::One,
            byte => Token::Char(byte),
        });
        at += 1;
    }
    out.push(if bytes.last() == Some(&b'/') {
        Token::End
    } else {
        Token::EndOrSlash
    });
    out
}

fn segments(path: &[u8], at: usize) -> Vec<usize> {
    let mut ends = vec![at];
    let mut from = at;
    while path.get(from) == Some(&b'/') {
        let length = path[from + 1..]
            .iter()
            .take_while(|byte| **byte != b'/')
            .count();
        if length == 0 {
            break;
        }
        from += 1 + length;
        ends.push(from);
    }
    ends
}

fn step(token: Token, path: &[u8], at: usize, next: &mut Vec<usize>) {
    let rest = &path[at..];
    match token {
        Token::Start if at == 0 => next.push(0),
        Token::Start | Token::AnyStart => {}
        Token::Char(want) => {
            if rest
                .first()
                .is_some_and(|byte| byte.eq_ignore_ascii_case(&want))
            {
                next.push(at + 1);
            }
        }
        Token::One => {
            if let Some(first) = rest.first().filter(|byte| **byte != b'/') {
                let width = match first {
                    0xf0.. => 4,
                    0xe0.. => 3,
                    0xc0.. => 2,
                    _ => 1,
                };
                next.push(at + width);
            }
        }
        Token::Star | Token::Plus => {
            let length = rest.iter().take_while(|byte| **byte != b'/').count();
            let ends = at + usize::from(token == Token::Plus)..=at + length;
            next.extend(ends.filter(|end| path.get(*end).is_none_or(|byte| byte & 0xc0 != 0x80)));
        }
        Token::Folders => next.extend(segments(path, at)),
        Token::SomeFolders => next.extend(segments(path, at).into_iter().skip(1)),
        Token::Rest if !rest.is_empty() => next.push(path.len()),
        Token::End if rest.is_empty() => next.push(at),
        Token::EndOrSlash if rest.is_empty() || rest == b"/" => next.push(at),
        _ => {}
    }
}

fn matches(tokens: &[Token], path: &[u8]) -> bool {
    let mut states = vec![0];
    for token in tokens {
        let mut next = Vec::new();
        if *token == Token::AnyStart {
            next.push(0);
            let slashes = path.iter().enumerate().filter(|(_, byte)| **byte == b'/');
            next.extend(slashes.map(|(at, _)| at + 1));
        } else {
            for at in states {
                step(*token, path, at, &mut next);
            }
        }
        next.sort_unstable();
        next.dedup();
        if next.is_empty() {
            return false;
        }
        states = next;
    }
    true
}

impl Ignore {
    pub fn add(&mut self, source: &str) -> Option<()> {
        for line in source.strip_suffix('\r').unwrap_or(source).split('\n') {
            let line = line.strip_suffix('\r').unwrap_or(line);
            if line.starts_with('#') || line.is_empty() {
                continue;
            }
            if !line.is_ascii() || line.contains(['[', '\\', '\0']) {
                return None;
            }
            let (negative, body) = match line.strip_prefix('!') {
                Some(body) => (true, body),
                None => (false, line),
            };
            let body = body.trim_end_matches(' ');
            if body.is_empty() {
                continue;
            }
            self.rules.push(Rule {
                negative,
                tokens: compile(body),
            });
        }
        Some(())
    }

    pub fn ignores(&self, path: &str, seen: &mut HashMap<String, bool>) -> bool {
        if let Some(known) = seen.get(path) {
            return *known;
        }
        let inner = path.strip_suffix('/').unwrap_or(path);
        let parent = inner.rfind('/').map(|at| &path[..=at]);
        let ignored = parent.is_some_and(|parent| self.ignores(parent, seen))
            || self
                .rules
                .iter()
                .rev()
                .find(|rule| matches(&rule.tokens, path.as_bytes()))
                .is_some_and(|rule| !rule.negative);
        seen.insert(path.to_string(), ignored);
        ignored
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ignored(rules: &str, path: &str) -> bool {
        let mut ignore = Ignore::default();
        ignore.add(rules).unwrap();
        ignore.ignores(path, &mut HashMap::new())
    }

    #[test]
    fn follows_gitignore_rules() {
        assert!(ignored("node_modules", "a/node_modules/"));
        assert!(ignored("/dist\n", "dist/x"));
        assert!(!ignored("/dist", "a/dist"));
        assert!(!ignored("build/", "build"));
        assert!(ignored("build/", "build/"));
        assert!(ignored("*.LOG\n!keep.log", "a/x.log"));
        assert!(!ignored("*.log\n!keep.log", "a/keep.log"));
        assert!(ignored("a/**/b", "a/x/y/b"));
        assert!(ignored("a/**/b", "a/b"));
        assert!(!ignored("a/**", "a/"));
        assert!(ignored("a/**", "a/c"));
        assert!(ignored("**/tmp", "x/tmp"));
        assert!(!ignored("*??", "日"));
        assert!(!ignored("# a\r\n\r\n", "a"));
        assert!(Ignore::default().add("[ab]").is_none());
    }
}
