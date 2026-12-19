use crate::mail::{html_to_text, Summary, Thread};
use async_imap::types::{Fetch, NameAttribute};
use futures_util::TryStreamExt;
use imap_proto::types::{Address, BodyStructure, ContentEncoding, SectionPath};
use serde_json::json;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;
use tokio_rustls::rustls;

const RESULT_LIMIT: usize = 20;
const PART_LIMIT: usize = 512 * 1024;
const LOOPBACK: [&str; 3] = ["localhost", "127.0.0.1", "::1"];

#[derive(Clone)]
pub struct Settings {
    pub host: String,
    pub port: u16,
    pub secure: bool,
    pub user: String,
    pub password: String,
}

#[derive(Debug)]
enum Stream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl AsyncRead for Stream {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Stream::Plain(stream) => Pin::new(stream).poll_read(cx, buf),
            Stream::Tls(stream) => Pin::new(stream.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for Stream {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Stream::Plain(stream) => Pin::new(stream).poll_write(cx, buf),
            Stream::Tls(stream) => Pin::new(stream.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Stream::Plain(stream) => Pin::new(stream).poll_flush(cx),
            Stream::Tls(stream) => Pin::new(stream.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Stream::Plain(stream) => Pin::new(stream).poll_shutdown(cx),
            Stream::Tls(stream) => Pin::new(stream.as_mut()).poll_shutdown(cx),
        }
    }
}

type Session = async_imap::Session<Stream>;

fn tls() -> tokio_rustls::TlsConnector {
    static CONFIG: std::sync::OnceLock<Arc<rustls::ClientConfig>> = std::sync::OnceLock::new();
    let config = CONFIG.get_or_init(|| {
        let mut roots = rustls::RootCertStore::empty();
        for cert in rustls_native_certs::load_native_certs().certs {
            let _ = roots.add(cert);
        }
        if roots.is_empty() {
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        }
        let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("tls versions")
            .with_root_certificates(roots)
            .with_no_client_auth();
        Arc::new(config)
    });
    tokio_rustls::TlsConnector::from(config.clone())
}

async fn wrap(host: &str, stream: TcpStream) -> Result<Stream, String> {
    let name = rustls::pki_types::ServerName::try_from(host.to_string()).map_err(|error| error.to_string())?;
    Ok(Stream::Tls(Box::new(tls().connect(name, stream).await.map_err(|error| error.to_string())?)))
}

fn error(value: impl std::fmt::Display) -> String {
    value.to_string()
}

async fn greeting(client: &mut async_imap::Client<impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + std::fmt::Debug + Send>) -> Result<(), String> {
    match client.read_response().await {
        Some(Ok(_)) => Ok(()),
        Some(Err(cause)) => Err(error(cause)),
        None => Err("imap_connection_closed".into()),
    }
}

async fn connect(settings: &Settings) -> Result<Session, String> {
    let tcp = tokio::time::timeout(std::time::Duration::from_secs(30), TcpStream::connect((settings.host.as_str(), settings.port)))
        .await
        .map_err(|_| "imap_timeout".to_string())?
        .map_err(error)?;
    let starttls = !settings.secure && !LOOPBACK.contains(&settings.host.to_lowercase().as_str());
    let stream = if settings.secure {
        wrap(&settings.host, tcp).await?
    } else if starttls {
        let mut client = async_imap::Client::new(tcp);
        greeting(&mut client).await?;
        client.run_command_and_check_ok("STARTTLS", None).await.map_err(error)?;
        wrap(&settings.host, client.into_inner()).await?
    } else {
        Stream::Plain(tcp)
    };
    let mut client = async_imap::Client::new(stream);
    if !starttls {
        greeting(&mut client).await?;
    }
    client.login(&settings.user, &settings.password).await.map_err(|(cause, _)| error(cause))
}

async fn session<T>(settings: &Settings, run: impl AsyncFnOnce(&mut Session) -> Result<T, String>) -> Result<T, String> {
    let mut session = connect(settings).await?;
    let result = run(&mut session).await;
    let _ = session.logout().await;
    result
}

pub async fn verify(settings: &Settings) -> Result<(), String> {
    session(settings, async |_| Ok(())).await
}

fn quote(value: &str) -> String {
    let clean: String = value.chars().filter(|c| *c != '\r' && *c != '\n').collect();
    format!("\"{}\"", clean.replace('\\', "\\\\").replace('"', "\\\""))
}

fn bytes(value: &Option<std::borrow::Cow<'_, [u8]>>) -> String {
    value.as_ref().map(|value| decode_words(&String::from_utf8_lossy(value))).unwrap_or_default()
}

fn iso_date(value: &Option<std::borrow::Cow<'_, [u8]>>) -> String {
    let text = bytes(value);
    chrono::DateTime::parse_from_rfc2822(text.trim())
        .map(|date| date.with_timezone(&chrono::Utc).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_default()
}

fn address(item: &Address<'_>) -> Option<String> {
    let mailbox = item.mailbox.as_ref().map(|value| String::from_utf8_lossy(value).to_string());
    let host = item.host.as_ref().map(|value| String::from_utf8_lossy(value).to_string());
    match (mailbox, host) {
        (Some(mailbox), Some(host)) => Some(format!("{mailbox}@{host}")),
        _ => None,
    }
}

fn plain_addresses(items: &Option<Vec<Address<'_>>>) -> String {
    items
        .iter()
        .flatten()
        .map(|item| address(item).unwrap_or_else(|| bytes(&item.name)))
        .collect::<Vec<_>>()
        .join(", ")
}

fn named_addresses(items: &Option<Vec<Address<'_>>>) -> String {
    items
        .iter()
        .flatten()
        .map(|item| {
            let name = bytes(&item.name);
            match address(item) {
                Some(address) if !name.is_empty() => format!("{name} <{address}>"),
                Some(address) => address,
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

pub fn decode_words(value: &str) -> String {
    let pattern = regex::Regex::new(r"=\?([^?]+)\?([bBqQ])\?([^?]*)\?=").expect("encoded word");
    let mut out = String::new();
    let mut last = 0;
    for found in pattern.captures_iter(value) {
        let whole = found.get(0).expect("match");
        let gap = &value[last..whole.start()];
        if last == 0 || !gap.trim().is_empty() {
            out.push_str(gap);
        }
        let text = &found[3];
        let raw = if found[2].eq_ignore_ascii_case("b") {
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, text).unwrap_or_default()
        } else {
            quoted_printable(text.replace('_', " ").as_bytes(), false)
        };
        out.push_str(&charset(&found[1], &raw));
        last = whole.end();
    }
    out.push_str(&value[last..]);
    out
}

fn charset(name: &str, raw: &[u8]) -> String {
    let name = name.to_ascii_lowercase();
    if name == "iso-8859-1" || name == "latin1" || name == "windows-1252" {
        return raw.iter().map(|byte| *byte as char).collect();
    }
    String::from_utf8_lossy(raw).to_string()
}

pub fn quoted_printable(input: &[u8], body: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut index = 0;
    while index < input.len() {
        let byte = input[index];
        if byte == b'=' {
            if body && input.get(index + 1) == Some(&b'\r') && input.get(index + 2) == Some(&b'\n') {
                index += 3;
                continue;
            }
            if body && input.get(index + 1) == Some(&b'\n') {
                index += 2;
                continue;
            }
            let hex = input.get(index + 1..index + 3).and_then(|pair| std::str::from_utf8(pair).ok()).and_then(|pair| u8::from_str_radix(pair, 16).ok());
            if let Some(value) = hex {
                out.push(value);
                index += 3;
                continue;
            }
        }
        out.push(byte);
        index += 1;
    }
    out
}

enum Encoding {
    Base64,
    QuotedPrintable,
    Raw,
}

struct Part {
    path: String,
    html: bool,
    encoding: Encoding,
    charset: String,
}

fn parts(structure: &BodyStructure<'_>, path: Vec<u32>, out: &mut Vec<Part>) {
    match structure {
        BodyStructure::Multipart { bodies, .. } => {
            for (index, body) in bodies.iter().enumerate() {
                let mut next = path.clone();
                next.push(index as u32 + 1);
                parts(body, next, out);
            }
        }
        BodyStructure::Text { common, other, .. } => {
            let subtype = common.ty.subtype.to_ascii_lowercase();
            if subtype == "plain" || subtype == "html" {
                let charset = common
                    .ty
                    .params
                    .iter()
                    .flatten()
                    .find(|(key, _)| key.eq_ignore_ascii_case("charset"))
                    .map(|(_, value)| value.to_string())
                    .unwrap_or_else(|| "utf-8".into());
                let path = if path.is_empty() { "1".to_string() } else { path.iter().map(u32::to_string).collect::<Vec<_>>().join(".") };
                out.push(Part { path, html: subtype == "html", encoding: match other.transfer_encoding {
                    ContentEncoding::Base64 => Encoding::Base64,
                    ContentEncoding::QuotedPrintable => Encoding::QuotedPrintable,
                    _ => Encoding::Raw,
                }, charset });
            }
        }
        _ => {}
    }
}

fn parse_id(id: &str) -> Result<(String, String), String> {
    let index = id.rfind(':').filter(|index| *index > 0).ok_or("imap_invalid_id")?;
    let uid = &id[index + 1..];
    if uid.is_empty() || !uid.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("imap_invalid_id".into());
    }
    Ok((id[..index].to_string(), uid.to_string()))
}

fn section(fetch: &Fetch, path: &str) -> Option<Vec<u8>> {
    let numbers: Vec<u32> = path.split('.').filter_map(|part| part.parse().ok()).collect();
    fetch.section(&SectionPath::Part(numbers, None)).map(<[u8]>::to_vec)
}

pub async fn search(settings: &Settings, query: &str) -> Result<Vec<Summary>, String> {
    let query = query.to_string();
    session(settings, async move |session| {
        session.examine("INBOX").await.map_err(error)?;
        let needle = quote(&query);
        let charset = if query.is_ascii() { "" } else { "CHARSET UTF-8 " };
        let found = session.uid_search(format!("{charset}OR OR SUBJECT {needle} FROM {needle} BODY {needle}")).await.map_err(error)?;
        let mut uids: Vec<u32> = found.into_iter().collect();
        uids.sort_unstable();
        let uids: Vec<u32> = uids.into_iter().rev().take(RESULT_LIMIT).collect();
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let set = uids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        let fetched: Vec<Fetch> = session.uid_fetch(set, "(UID ENVELOPE)").await.map_err(error)?.try_collect().await.map_err(error)?;
        let mut messages: Vec<(u32, Summary)> = fetched
            .iter()
            .filter_map(|fetch| {
                let uid = fetch.uid?;
                let envelope = fetch.envelope();
                Some((
                    uid,
                    Summary {
                        id: format!("INBOX:{uid}"),
                        subject: envelope.map(|e| bytes(&e.subject)).unwrap_or_default(),
                        from: envelope.map(|e| plain_addresses(&e.from)).unwrap_or_default(),
                        date: envelope.map(|e| iso_date(&e.date)).unwrap_or_default(),
                        snippet: String::new(),
                    },
                ))
            })
            .collect();
        messages.sort_by(|left, right| right.0.cmp(&left.0));
        Ok(messages.into_iter().map(|(_, summary)| summary).collect())
    })
    .await
}

pub async fn fetch_thread(settings: &Settings, id: &str) -> Result<Thread, String> {
    let (mailbox, uid) = parse_id(id)?;
    let id = id.to_string();
    session(settings, async move |session| {
        session.examine(&mailbox).await.map_err(error)?;
        let fetched: Vec<Fetch> = session.uid_fetch(&uid, "(UID ENVELOPE BODYSTRUCTURE)").await.map_err(error)?.try_collect().await.map_err(error)?;
        let Some(message) = fetched.first() else {
            return Ok(Thread { id, messages: Vec::new() });
        };
        let envelope = message.envelope();
        let mut list = Vec::new();
        if let Some(structure) = message.bodystructure() {
            parts(structure, Vec::new(), &mut list);
        }
        let pick = list.iter().position(|part| !part.html).or_else(|| list.iter().position(|part| part.html)).map(|index| list.swap_remove(index));
        let mut text = String::new();
        if let Some(part) = pick {
            let query = format!("(BODY.PEEK[{}]<0.{PART_LIMIT}>)", part.path);
            let body: Vec<Fetch> = session.uid_fetch(&uid, query).await.map_err(error)?.try_collect().await.map_err(error)?;
            let raw = body.iter().find_map(|fetch| section(fetch, &part.path)).unwrap_or_default();
            let decoded = match part.encoding {
                Encoding::Base64 => {
                    let clean: Vec<u8> = raw.into_iter().filter(|byte| !byte.is_ascii_whitespace()).collect();
                    base64::Engine::decode(&base64::engine::general_purpose::STANDARD, clean).unwrap_or_default()
                }
                Encoding::QuotedPrintable => quoted_printable(&raw, true),
                Encoding::Raw => raw,
            };
            let decoded = charset(&part.charset, &decoded);
            text = if part.html { html_to_text(&decoded) } else { decoded.trim().to_string() };
        }
        Ok(Thread {
            id,
            messages: vec![json!({
                "from": envelope.map(|e| named_addresses(&e.from)).unwrap_or_default(),
                "to": envelope.map(|e| named_addresses(&e.to)).unwrap_or_default(),
                "date": envelope.map(|e| iso_date(&e.date)).unwrap_or_default(),
                "text": text,
            })],
        })
    })
    .await
}

pub async fn append_draft(settings: &Settings, raw: &str) -> Result<String, String> {
    let raw = raw.to_string();
    session(settings, async move |session| {
        let names: Vec<_> = session.list(Some(""), Some("*")).await.map_err(error)?.try_collect().await.map_err(error)?;
        let drafts = names
            .iter()
            .find(|name| name.attributes().iter().any(|attribute| matches!(attribute, NameAttribute::Drafts)))
            .or_else(|| names.iter().find(|name| name.name().rsplit(name.delimiter().unwrap_or("/")).next().unwrap_or_default().eq_ignore_ascii_case("drafts")))
            .map(|name| name.name().to_string())
            .unwrap_or_else(|| "Drafts".into());
        session.append(&drafts, Some("(\\Draft)"), None, raw.as_bytes()).await.map_err(error)?;
        Ok(format!("{drafts}:appended"))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_headers_and_bodies() {
        assert_eq!(decode_words("=?UTF-8?B?w6l0w6k=?= report"), "été report");
        assert_eq!(decode_words("=?iso-8859-1?Q?caf=E9_ok?="), "café ok");
        assert_eq!(decode_words("=?UTF-8?Q?a?= =?UTF-8?Q?b?="), "ab");
        assert_eq!(quoted_printable(b"soft=\r\nbreak =3D", true), b"softbreak =");
    }

    #[test]
    fn parses_ids() {
        assert_eq!(parse_id("INBOX:42").unwrap(), ("INBOX".into(), "42".into()));
        assert!(parse_id(":42").is_err());
        assert!(parse_id("INBOX:x").is_err());
    }
}
