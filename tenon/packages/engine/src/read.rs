use std::io::Read;

const MAX_LINE_LENGTH: usize = 2000;
const MAX_LINE_SUFFIX: &str = "... (line truncated to 2000 chars)";
const MAX_BYTES: usize = 50 * 1024;
const CHUNK: usize = 64 * 1024;

#[derive(Debug, Default, PartialEq)]
pub struct Lines {
    pub raw: Vec<String>,
    pub count: usize,
    pub cut: bool,
    pub more: bool,
}

struct State {
    start: usize,
    limit: usize,
    lines: Lines,
    bytes: usize,
    done: bool,
}

impl State {
    fn collecting(&self) -> bool {
        self.lines.count >= self.start && !self.lines.more
    }

    fn push(&mut self, line: &[u8]) {
        self.lines.count += 1;
        if self.lines.count <= self.start {
            return;
        }
        if self.lines.raw.len() >= self.limit {
            self.lines.more = true;
            return;
        }
        let text = clip(&String::from_utf8_lossy(line));
        let size = text.len() + usize::from(!self.lines.raw.is_empty());
        if self.bytes + size <= MAX_BYTES {
            self.lines.raw.push(text);
            self.bytes += size;
            return;
        }
        self.lines.cut = true;
        self.lines.more = true;
        self.done = true;
    }
}

fn clip(text: &str) -> String {
    let mut units = 0usize;
    for (index, character) in text.char_indices() {
        let width = character.len_utf16();
        if units + width > MAX_LINE_LENGTH {
            let mut out = text[..index].to_string();
            if units < MAX_LINE_LENGTH {
                out.push('\u{FFFD}');
            }
            out.push_str(MAX_LINE_SUFFIX);
            return out;
        }
        units += width;
    }
    text.to_string()
}

fn incomplete(line: &[u8]) -> usize {
    let length = line.len();
    for back in 1..=length.min(3) {
        let lead = line[length - back];
        if (0x80..=0xBF).contains(&lead) {
            continue;
        }
        let needed = match lead {
            0xC2..=0xDF => 2,
            0xE0..=0xEF => 3,
            0xF0..=0xF4 => 4,
            _ => return 0,
        };
        if back >= needed {
            return 0;
        }
        if back >= 2 {
            let second = line[length - back + 1];
            let range = match lead {
                0xE0 => 0xA0..=0xBF,
                0xED => 0x80..=0x9F,
                0xF0 => 0x90..=0xBF,
                0xF4 => 0x80..=0x8F,
                _ => 0x80..=0xBF,
            };
            if !range.contains(&second) {
                return 0;
            }
        }
        return back;
    }
    0
}

pub fn lines<R: Read>(mut reader: R, offset: usize, limit: usize) -> std::io::Result<Lines> {
    let mut state = State {
        start: offset.saturating_sub(1),
        limit,
        lines: Lines::default(),
        bytes: 0,
        done: false,
    };
    let mut buffer = vec![0u8; CHUNK];
    let mut current: Vec<u8> = Vec::new();
    let mut length = 0usize;
    let mut tail: Vec<u8> = Vec::new();
    let mut after_cr = false;
    let mut head = Vec::new();
    while head.len() < 3 {
        let read = reader.read(&mut buffer[..3 - head.len()])?;
        if read == 0 {
            break;
        }
        head.extend_from_slice(&buffer[..read]);
    }
    if head == b"\xEF\xBB\xBF" {
        head.clear();
    }
    if split(&head, &mut state, &mut current, &mut length, &mut tail, &mut after_cr) {
        return Ok(state.lines);
    }
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        if split(&buffer[..read], &mut state, &mut current, &mut length, &mut tail, &mut after_cr) {
            return Ok(state.lines);
        }
    }
    if state.collecting() {
        let keep = current.len() - incomplete(&current);
        if keep > 0 {
            state.push(&current[..keep]);
        }
    } else if length > incomplete(&tail) {
        state.push(&[]);
    }
    Ok(state.lines)
}

fn split(
    chunk: &[u8],
    state: &mut State,
    current: &mut Vec<u8>,
    length: &mut usize,
    tail: &mut Vec<u8>,
    after_cr: &mut bool,
) -> bool {
    let mut from = 0usize;
    if chunk.is_empty() {
        return false;
    }
    if *after_cr {
        *after_cr = false;
        if chunk[0] == b'\n' {
            from = 1;
        }
    }
    while from < chunk.len() {
        match memchr::memchr2(b'\r', b'\n', &chunk[from..]) {
            Some(found) => {
                let end = from + found;
                if state.collecting() {
                    current.extend_from_slice(&chunk[from..end]);
                    let line = std::mem::take(current);
                    state.push(&line);
                } else {
                    state.push(&[]);
                }
                *length = 0;
                tail.clear();
                if state.done {
                    return true;
                }
                if chunk[end] == b'\r' {
                    if end + 1 == chunk.len() {
                        *after_cr = true;
                        from = chunk.len();
                    } else {
                        from = end + if chunk[end + 1] == b'\n' { 2 } else { 1 };
                    }
                } else {
                    from = end + 1;
                }
            }
            None => {
                let rest = &chunk[from..];
                if state.collecting() {
                    current.extend_from_slice(rest);
                } else {
                    *length += rest.len();
                    tail.extend_from_slice(rest);
                    if tail.len() > 3 {
                        tail.drain(..tail.len() - 3);
                    }
                }
                from = chunk.len();
            }
        }
    }
    false
}

pub fn read_file(path: &str, offset: usize, limit: usize) -> std::io::Result<Lines> {
    lines(std::fs::File::open(path)?, offset, limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Chunks<'a> {
        parts: Vec<&'a [u8]>,
        read: usize,
    }

    impl Read for Chunks<'_> {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            if self.parts.is_empty() {
                return Ok(0);
            }
            let part = self.parts[0];
            let size = part.len().min(buffer.len());
            buffer[..size].copy_from_slice(&part[..size]);
            if size == part.len() {
                self.parts.remove(0);
            } else {
                self.parts[0] = &part[size..];
            }
            self.read += size;
            Ok(size)
        }
    }

    fn run(parts: Vec<&[u8]>, offset: usize, limit: usize) -> Lines {
        lines(Chunks { parts, read: 0 }, offset, limit).unwrap()
    }

    #[test]
    fn splits_like_effect_split_lines() {
        let all = run(vec![b"a\r", b"\nb\rc\n\nd"], 1, 10);
        assert_eq!(all.raw, vec!["a", "b", "c", "", "d"]);
        assert_eq!(all.count, 5);
        assert!(!all.more);
        assert_eq!(run(vec![b"a\n"], 1, 10).raw, vec!["a"]);
        assert_eq!(run(vec![b"\xEF\xBB", b"\xBFx\xE2\x82\nok\xE2\x82"], 1, 10).raw, vec!["x\u{FFFD}", "ok"]);
        assert_eq!(run(vec![b"\xE2\x82"], 1, 10).count, 0);
    }

    #[test]
    fn pages_counts_and_stops_at_the_byte_cap() {
        let paged = run(vec![b"1\n2\n3\n4\n5"], 2, 2);
        assert_eq!(paged.raw, vec!["2", "3"]);
        assert_eq!(paged.count, 5);
        assert!(paged.more && !paged.cut);
        let line = vec![b'x'; 80];
        let mut text = Vec::new();
        for _ in 0..50_000 {
            text.extend_from_slice(&line);
            text.push(b'\n');
        }
        let mut reader = Chunks { parts: text.chunks(CHUNK).collect(), read: 0 };
        let capped = lines(&mut reader, 1, 100_000).unwrap();
        assert!(capped.cut && capped.more);
        assert!(reader.read < text.len() / 2);
        let long = "é".repeat(2500);
        let clipped = run(vec![long.as_bytes()], 1, 10);
        assert_eq!(clipped.raw[0], format!("{}{}", "é".repeat(2000), MAX_LINE_SUFFIX));
        let pairs = format!("a{}", "😀".repeat(1500));
        let split = run(vec![pairs.as_bytes()], 1, 10);
        assert_eq!(split.raw[0], format!("a{}\u{FFFD}{}", "😀".repeat(999), MAX_LINE_SUFFIX));
        let exact = "😀".repeat(1000);
        assert_eq!(run(vec![exact.as_bytes()], 1, 10).raw[0], exact);
    }
}
