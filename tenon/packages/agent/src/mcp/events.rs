#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Event {
    pub id: Option<String>,
    pub name: Option<String>,
    pub data: String,
}

#[derive(Default)]
pub struct Events {
    line: Vec<u8>,
    after_return: bool,
    started: bool,
    event: Event,
    has_data: bool,
    pub retry_ms: Option<u64>,
}

impl Events {
    pub fn feed(&mut self, chunk: &[u8]) -> Vec<Event> {
        let mut found = Vec::new();
        for &byte in chunk {
            if std::mem::take(&mut self.after_return) && byte == b'\n' {
                continue;
            }
            if byte != b'\n' && byte != b'\r' {
                self.line.push(byte);
                continue;
            }
            self.after_return = byte == b'\r';
            let line = std::mem::take(&mut self.line);
            found.extend(self.read(&String::from_utf8_lossy(&line)));
        }
        found
    }

    fn read(&mut self, line: &str) -> Option<Event> {
        let first = !std::mem::replace(&mut self.started, true);
        let line = line
            .strip_prefix('\u{feff}')
            .filter(|_| first)
            .unwrap_or(line);
        if line.is_empty() {
            let event = std::mem::take(&mut self.event);
            return std::mem::take(&mut self.has_data).then_some(event);
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "event" => self.event.name = (!value.is_empty()).then(|| value.to_owned()),
            "id" => self.event.id = (!value.contains('\0')).then(|| value.to_owned()),
            "data" => {
                if std::mem::replace(&mut self.has_data, true) {
                    self.event.data.push('\n');
                }
                self.event.data.push_str(value);
            }
            "retry" if value.bytes().all(|byte| byte.is_ascii_digit()) => {
                self.retry_ms = value.parse().ok().or(self.retry_ms);
            }
            _ => {}
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_events_split_anywhere() {
        let source = "\u{feff}id: 1\ndata:\n\n: note\r\nretry: 25\r\nevent: endpoint\r\ndata: /a\r\ndata: b\r\n\r\nevent: none\n\n";
        for size in 1..source.len() {
            let mut events = Events::default();
            let chunks = source.as_bytes().chunks(size);
            let found: Vec<_> = chunks.flat_map(|chunk| events.feed(chunk)).collect();
            assert_eq!(found.len(), 2);
            assert_eq!(found[0].id.as_deref(), Some("1"));
            assert_eq!(found[0].data, "");
            assert_eq!(found[1].name.as_deref(), Some("endpoint"));
            assert_eq!(found[1].data, "/a\nb");
            assert_eq!(events.retry_ms, Some(25));
        }
    }
}
