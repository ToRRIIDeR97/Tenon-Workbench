use std::io::Read;

const MAX_LINE_LENGTH: usize = 2000;
const MAX_LINE_SUFFIX: &str = "... (line truncated to 2000 chars)";
const MAX_BYTES: usize = 50 * 1024;
const CHUNK: usize = 64 * 1024;
const NEWLINE: u16 = b'\n' as u16;
const RETURN: u16 = b'\r' as u16;

#[derive(Debug, PartialEq)]
pub enum Stop {
    Binary,
    Malformed,
}

#[derive(Debug, Default, PartialEq)]
pub struct Page {
    pub content: String,
    pub lines: usize,
    pub next: Option<usize>,
}

struct State {
    offset: usize,
    limit: usize,
    lines: Vec<String>,
    bytes: usize,
    line: usize,
    next: Option<usize>,
    pending: Vec<u16>,
    discard: bool,
    carry: Vec<u8>,
    started: bool,
}

fn binary(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    let mut odd = 0usize;
    for &byte in bytes {
        if byte == 0 {
            return true;
        }
        if byte < 9 || (byte > 13 && byte < 32) {
            odd += 1;
        }
    }
    odd as f64 / bytes.len() as f64 > 0.3
}

fn strip_return(mut line: Vec<u16>) -> Vec<u16> {
    if line.last() == Some(&RETURN) {
        line.pop();
    }
    line
}

impl State {
    fn full(&self) -> bool {
        self.lines.len() >= self.limit || self.bytes >= MAX_BYTES
    }

    fn append(&mut self, input: Vec<u16>) -> bool {
        if self.line < self.offset {
            self.line += 1;
            return true;
        }
        if self.full() {
            self.next = Some(self.line);
            return false;
        }
        let text = if input.len() > MAX_LINE_LENGTH {
            String::from_utf16_lossy(&input[..MAX_LINE_LENGTH]) + MAX_LINE_SUFFIX
        } else {
            String::from_utf16_lossy(&input)
        };
        let size = text.len() + usize::from(!self.lines.is_empty());
        if self.bytes + size > MAX_BYTES {
            self.next = Some(self.line);
            return false;
        }
        self.lines.push(text);
        self.bytes += size;
        self.line += 1;
        true
    }

    fn consume(&mut self, text: &str) -> bool {
        let units: Vec<u16> = text.encode_utf16().collect();
        let mut rest = &units[..];
        loop {
            let Some(index) = rest.iter().position(|&unit| unit == NEWLINE) else {
                if !self.discard {
                    self.pending.extend_from_slice(rest);
                    if self.pending.len() > MAX_LINE_LENGTH {
                        self.pending.truncate(MAX_LINE_LENGTH + 1);
                        self.discard = true;
                    }
                }
                return true;
            };
            let mut current = std::mem::take(&mut self.pending);
            if !self.discard {
                current.extend_from_slice(&rest[..index]);
            }
            self.discard = false;
            rest = &rest[index + 1..];
            if !self.append(strip_return(current)) {
                return false;
            }
        }
    }

    fn decode(&mut self, segment: &[u8]) -> Result<String, Stop> {
        self.carry.extend_from_slice(segment);
        let text = match std::str::from_utf8(&self.carry) {
            Ok(text) => {
                let text = text.to_string();
                self.carry.clear();
                text
            }
            Err(error) if error.error_len().is_none() => {
                let valid = error.valid_up_to();
                let text = String::from_utf8_lossy(&self.carry[..valid]).into_owned();
                self.carry.drain(..valid);
                text
            }
            Err(_) => return Err(Stop::Malformed),
        };
        if self.started || text.is_empty() {
            return Ok(text);
        }
        self.started = true;
        Ok(text.strip_prefix('\u{feff}').map(str::to_string).unwrap_or(text))
    }

    fn chunk(&mut self, chunk: &[u8]) -> Result<bool, Stop> {
        let mut start = 0;
        while start < chunk.len() {
            if self.full() {
                self.next = Some(self.line);
                return Ok(false);
            }
            let end = memchr::memchr(b'\n', &chunk[start..]).map_or(chunk.len(), |index| start + index + 1);
            let segment = &chunk[start..end];
            if binary(segment) {
                return Err(Stop::Binary);
            }
            let text = self.decode(segment)?;
            if !self.consume(&text) {
                return Ok(false);
            }
            start = end;
        }
        Ok(true)
    }
}

fn fill<R: Read>(reader: &mut R, size: usize) -> std::io::Result<Vec<u8>> {
    let mut buffer = vec![0u8; size];
    let mut filled = 0;
    while filled < size {
        match reader.read(&mut buffer[filled..]) {
            Ok(0) => break,
            Ok(count) => filled += count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    buffer.truncate(filled);
    Ok(buffer)
}

pub fn page<R: Read>(mut reader: R, first: usize, offset: usize, limit: usize) -> std::io::Result<Result<Page, Stop>> {
    let mut state = State {
        offset,
        limit,
        lines: Vec::new(),
        bytes: 0,
        line: 1,
        next: None,
        pending: Vec::new(),
        discard: false,
        carry: Vec::new(),
        started: false,
    };
    let mut done = false;
    let mut chunk = fill(&mut reader, first)?;
    loop {
        match state.chunk(&chunk) {
            Ok(true) => {}
            Ok(false) => {
                done = true;
                break;
            }
            Err(stop) => return Ok(Err(stop)),
        }
        chunk = fill(&mut reader, CHUNK)?;
        if chunk.is_empty() {
            break;
        }
    }
    if !done {
        if !state.carry.is_empty() {
            return Ok(Err(Stop::Malformed));
        }
        if !state.pending.is_empty() {
            let pending = std::mem::take(&mut state.pending);
            state.append(strip_return(pending));
        }
    }
    Ok(Ok(Page { lines: state.lines.len(), content: state.lines.join("\n"), next: state.next }))
}

pub fn read_file(path: &str, first: usize, offset: usize, limit: usize) -> std::io::Result<Result<Page, Stop>> {
    page(std::fs::File::open(path)?, first, offset, limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(bytes: &[u8], offset: usize, limit: usize) -> Result<Page, Stop> {
        page(bytes, bytes.len().clamp(1, CHUNK), offset, limit).unwrap()
    }

    #[test]
    fn pages_lines() {
        let page = read(b"\xEF\xBB\xBFa\r\nb\nc", 1, 2).unwrap();
        assert_eq!(page, Page { content: "a\nb".into(), lines: 2, next: Some(3) });
        assert_eq!(read(b"a\nb\nc", 2, 5).unwrap().content, "b\nc");
        assert_eq!(read(b"a\x00b", 1, 5), Err(Stop::Binary));
        assert_eq!(read(b"a\xFFb", 1, 5), Err(Stop::Malformed));
        assert_eq!(read(b"a\xE2\x82", 1, 5), Err(Stop::Malformed));
        let long = "x".repeat(70_000);
        let page = read(long.as_bytes(), 1, 5).unwrap();
        assert_eq!(page.content, format!("{}{}", "x".repeat(2000), MAX_LINE_SUFFIX));
    }
}
