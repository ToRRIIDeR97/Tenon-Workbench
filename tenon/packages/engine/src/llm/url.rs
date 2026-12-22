use std::fmt::Write;

fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let hex = |index: usize| (*bytes.get(index)? as char).to_digit(16);
        let escaped = match bytes[at] {
            b'%' => hex(at + 1).zip(hex(at + 2)),
            _ => None,
        };
        if let Some((high, low)) = escaped {
            out.push((high * 16 + low) as u8);
            at += 3;
        } else {
            out.push(if bytes[at] == b'+' { b' ' } else { bytes[at] });
            at += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn encode(text: &str, plain: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || plain.as_bytes().contains(&byte) {
            out.push(byte as char);
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

pub fn component(text: &str) -> String {
    encode(text, "-_.!~*'()")
}

pub fn strict(text: &str) -> String {
    encode(text, "-_.~")
}

pub struct Url<'a> {
    pub host: &'a str,
    pub path: &'a str,
    before_query: &'a str,
    pub query: Vec<(String, String)>,
    hash: &'a str,
}

impl<'a> Url<'a> {
    pub fn parse(url: &'a str) -> Option<Url<'a>> {
        let (rest, hash) = url.split_at(url.find('#').unwrap_or(url.len()));
        let (before_query, query) = rest.split_once('?').unwrap_or((rest, ""));
        let (_, rest) = before_query.split_once("://")?;
        let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
        let pairs = query
            .split('&')
            .filter(|pair| !pair.is_empty())
            .map(|pair| {
                let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
                (decode(name), decode(value))
            });
        Some(Url {
            host: authority
                .rsplit('@')
                .next()
                .filter(|host| !host.is_empty())?,
            path,
            before_query,
            query: pairs.collect(),
            hash,
        })
    }

    pub fn text(&self) -> String {
        let form = |text: &str| encode(text, "-_.* ").replace(' ', "+");
        let pairs = self.query.iter();
        let pairs: Vec<String> = pairs
            .map(|(name, value)| format!("{}={}", form(name), form(value)))
            .collect();
        let mark = if pairs.is_empty() { "" } else { "?" };
        format!(
            "{}{mark}{}{}",
            self.before_query,
            pairs.join("&"),
            self.hash
        )
    }
}
