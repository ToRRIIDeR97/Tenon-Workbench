use serde_json::{json, Value};

use super::{parse, Fault};
use crate::json::utf16_len;

const MAX_PENDING: usize = 10 * 1024 * 1024;
const MAX_MESSAGE: usize = 25 * 1024 * 1024;

pub enum Framing {
    Sse(Sse),
    AwsEventStream(AwsEventStream),
}

impl Framing {
    pub fn feed(&mut self, chunk: &[u8]) -> Result<Vec<String>, Fault> {
        match self {
            Framing::Sse(state) => state.feed(chunk),
            Framing::AwsEventStream(state) => state.feed(chunk),
        }
    }

    pub fn ended(&self) -> bool {
        matches!(self, Framing::Sse(state) if state.ended)
    }
}

fn fault(message: String, raw: Option<String>) -> Fault {
    Fault::Output { message, raw }
}

#[derive(Default)]
pub struct Sse {
    plain: bool,
    line: Vec<u8>,
    data: String,
    started: bool,
    after_return: bool,
    ended: bool,
}

impl Sse {
    pub fn plain() -> Sse {
        Sse {
            plain: true,
            ..Sse::default()
        }
    }

    fn feed(&mut self, chunk: &[u8]) -> Result<Vec<String>, Fault> {
        let mut frames = Vec::new();
        if self.ended {
            return Ok(frames);
        }
        let mut rest = chunk;
        while let Some(&first) = rest.first() {
            if std::mem::take(&mut self.after_return) && first == b'\n' {
                rest = &rest[1..];
                continue;
            }
            let Some(end) = memchr::memchr2(b'\r', b'\n', rest) else {
                self.line.extend_from_slice(rest);
                break;
            };
            self.line.extend_from_slice(&rest[..end]);
            self.after_return = rest[end] == b'\r';
            rest = &rest[end + 1..];
            let line = std::mem::take(&mut self.line);
            self.line(&line, &mut frames);
        }
        if self.line.len() + self.data.len() > MAX_PENDING {
            let pending = String::from_utf8_lossy(&self.line);
            if utf16_len(&pending) + utf16_len(&self.data) > MAX_PENDING {
                return Err(fault(
                    format!("Pending SSE event exceeded the maximum size of {MAX_PENDING}"),
                    None,
                ));
            }
        }
        Ok(frames)
    }

    fn line(&mut self, line: &[u8], frames: &mut Vec<String>) {
        let decoded = String::from_utf8_lossy(line);
        let mut line = decoded.as_ref();
        if !std::mem::replace(&mut self.started, true) {
            for _ in 0..2 {
                line = line.strip_prefix('\u{feff}').unwrap_or(line);
            }
        }
        if line.is_empty() {
            let mut data = std::mem::take(&mut self.data);
            let sent = data.pop().is_some() && self.plain;
            if (sent || !data.is_empty()) && data != "[DONE]" {
                frames.push(data);
            }
            return;
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "data" => {
                self.data.push_str(value);
                self.data.push('\n');
            }
            "retry" if !self.plain => {
                self.ended |= !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit());
            }
            _ => {}
        }
    }
}

#[derive(Default)]
pub struct AwsEventStream {
    buffer: Vec<u8>,
}

impl AwsEventStream {
    fn feed(&mut self, chunk: &[u8]) -> Result<Vec<String>, Fault> {
        self.buffer.extend_from_slice(chunk);
        let mut frames = Vec::new();
        let mut start = 0;
        while let Some(total) = be_u32(&self.buffer[start..], 0) {
            if total > MAX_MESSAGE {
                return Err(undecodable("the message is too large"));
            }
            let Some(message) = self.buffer.get(start..start + total) else {
                break;
            };
            start += total;
            let (headers, body) = open_message(message).map_err(undecodable)?;
            if let Some(frame) = event(headers, body)? {
                frames.push(frame);
            }
        }
        self.buffer.drain(..start);
        Ok(frames)
    }
}

fn undecodable(reason: &str) -> Fault {
    fault(
        format!("Failed to decode Bedrock Converse event-stream frame: {reason}"),
        None,
    )
}

fn be_u32(bytes: &[u8], at: usize) -> Option<usize> {
    let bytes = bytes.get(at..at + 4)?;
    Some(u32::from_be_bytes(bytes.try_into().ok()?) as usize)
}

const CRC_TABLE: [u32; 256] = {
    let mut table = [0; 256];
    let mut index = 0;
    while index < 256 {
        let mut value = index as u32;
        let mut bit = 0;
        while bit < 8 {
            value = (value >> 1) ^ (0xedb8_8320 & (value & 1).wrapping_neg());
            bit += 1;
        }
        table[index] = value;
        index += 1;
    }
    table
};

fn crc32(bytes: &[u8]) -> usize {
    let crc = bytes.iter().fold(u32::MAX, |crc, byte| {
        CRC_TABLE[((crc ^ u32::from(*byte)) & 0xff) as usize] ^ (crc >> 8)
    });
    !crc as usize
}

type Headers<'a> = Vec<(String, &'a [u8])>;

fn open_message(message: &[u8]) -> Result<(Headers<'_>, &[u8]), &'static str> {
    let Some(end) = message.len().checked_sub(4).filter(|end| *end >= 12) else {
        return Err("the message is too short");
    };
    if be_u32(message, 8) != Some(crc32(&message[..8])) {
        return Err("the prelude checksum does not match");
    }
    if be_u32(message, end) != Some(crc32(&message[..end])) {
        return Err("the message checksum does not match");
    }
    let split = 12 + be_u32(message, 4).unwrap_or_default();
    match (message.get(12..split), message.get(split..end)) {
        (Some(headers), Some(body)) => {
            let headers = read_headers(headers).ok_or("the headers are malformed")?;
            Ok((headers, body))
        }
        _ => Err("the headers are longer than the message"),
    }
}

fn read_headers(mut bytes: &[u8]) -> Option<Headers<'_>> {
    fn take<'a>(bytes: &mut &'a [u8], count: usize) -> Option<&'a [u8]> {
        let (taken, rest) = bytes.split_at_checked(count)?;
        *bytes = rest;
        Some(taken)
    }
    let mut headers = Vec::new();
    while !bytes.is_empty() {
        let length = take(&mut bytes, 1)?[0];
        let name = String::from_utf8_lossy(take(&mut bytes, length.into())?).into_owned();
        let kind = take(&mut bytes, 1)?[0];
        let size = match kind {
            0 | 1 => 0,
            2 => 1,
            3 => 2,
            4 => 4,
            5 | 8 => 8,
            6 | 7 => {
                let size = take(&mut bytes, 2)?;
                u16::from_be_bytes([size[0], size[1]]).into()
            }
            9 => 16,
            _ => return None,
        };
        let value = take(&mut bytes, size)?;
        if kind == 7 {
            headers.push((name, value));
        }
    }
    Some(headers)
}

fn event(headers: Headers, body: &[u8]) -> Result<Option<String>, Fault> {
    let header = |wanted: &str| {
        let found = headers.iter().find(|(name, _)| name == wanted);
        found.map(|(_, value)| String::from_utf8_lossy(value))
    };
    if header(":message-type").as_deref() != Some("event") {
        return Ok(None);
    }
    let Some(kind) = header(":event-type") else {
        return Ok(None);
    };
    let body = String::from_utf8_lossy(body);
    let body = body.strip_prefix('\u{feff}').unwrap_or(&body);
    if body.is_empty() {
        return Ok(None);
    }
    let mut payload = parse(body).ok_or_else(|| {
        fault(
            "Failed to parse Bedrock Converse event-stream payload".to_owned(),
            Some(body.to_owned()),
        )
    })?;
    if let Value::Object(fields) = &mut payload {
        fields.shift_remove("p");
    }
    Ok(Some(json!({ kind: payload }).to_string()))
}
