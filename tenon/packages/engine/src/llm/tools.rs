use serde_json::Value;

use super::{parse, Event, Fault};
use crate::sessions::array_index;

#[derive(Clone, Default)]
pub struct Tool {
    pub id: String,
    pub name: String,
    pub input: String,
    pub executed: bool,
    pub metadata: Option<Value>,
}

pub struct Tools {
    route: &'static str,
    pending: Vec<(String, Tool)>,
}

pub fn js_ordered<T>(entries: &mut [(String, T)]) {
    entries.sort_by_key(|(key, _)| array_index(key).map_or((true, 0), |index| (false, index)));
}

fn missing(message: &str) -> Fault {
    Fault::Output {
        message: message.to_owned(),
        raw: None,
    }
}

impl Tools {
    pub fn new(route: &'static str) -> Tools {
        Tools {
            route,
            pending: Vec::new(),
        }
    }

    fn get(&mut self, key: &str) -> Option<&mut Tool> {
        let found = self.pending.iter_mut().find(|(name, _)| name == key);
        found.map(|(_, tool)| tool)
    }

    pub fn contains(&self, key: &str) -> bool {
        self.pending.iter().any(|(name, _)| name == key)
    }

    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    pub fn start(&mut self, key: &str, tool: Tool) {
        match self.get(key) {
            Some(current) => *current = tool,
            None => self.pending.push((key.to_owned(), tool)),
        }
    }

    pub fn append_or_start(
        &mut self,
        key: &str,
        id: Option<&str>,
        name: Option<&str>,
        text: &str,
        message: &str,
    ) -> Result<Vec<Event>, Fault> {
        let known = self.contains(key);
        if !known {
            let (Some(id), Some(name)) = (id, name) else {
                return Err(missing(message));
            };
            if id.is_empty() || name.is_empty() {
                return Err(missing(message));
            }
            self.start(
                key,
                Tool {
                    id: id.to_owned(),
                    name: name.to_owned(),
                    ..Tool::default()
                },
            );
        }
        let tool = self.get(key).ok_or_else(|| missing(message))?;
        for (field, value) in [(&mut tool.id, id), (&mut tool.name, name)] {
            if let Some(value) = value {
                if value.is_empty() {
                    return Err(missing(message));
                }
                value.clone_into(field);
            }
        }
        let mut events = Vec::new();
        if !known {
            events.push(Event::ToolInputStart {
                id: tool.id.clone(),
                name: tool.name.clone(),
                provider_metadata: None,
            });
        }
        events.extend(append(tool, text));
        Ok(events)
    }

    pub fn append_existing(
        &mut self,
        key: &str,
        text: &str,
        message: &str,
    ) -> Result<Option<Event>, Fault> {
        let tool = self.get(key).ok_or_else(|| missing(message))?;
        Ok(append(tool, text))
    }

    pub fn finish(&mut self, key: &str, input: Option<&str>) -> Result<Vec<Event>, Fault> {
        let Some(index) = self.pending.iter().position(|(name, _)| name == key) else {
            return Ok(Vec::new());
        };
        let (_, tool) = self.pending.remove(index);
        Ok(call(self.route, tool, input)?.into())
    }

    pub fn finish_all(&mut self) -> Result<Vec<Event>, Fault> {
        let mut pending = std::mem::take(&mut self.pending);
        js_ordered(&mut pending);
        let mut events = Vec::new();
        for (_, tool) in pending {
            events.extend(call(self.route, tool, None)?);
        }
        Ok(events)
    }
}

fn append(tool: &mut Tool, text: &str) -> Option<Event> {
    if text.is_empty() {
        return None;
    }
    tool.input.push_str(text);
    Some(Event::ToolInputDelta {
        id: tool.id.clone(),
        name: tool.name.clone(),
        text: text.to_owned(),
    })
}

fn call(route: &str, tool: Tool, input: Option<&str>) -> Result<[Event; 2], Fault> {
    let raw = match input.unwrap_or(&tool.input) {
        "" => "{}",
        raw => raw,
    };
    let input = parse(raw).ok_or_else(|| Fault::Output {
        message: format!("Invalid JSON input for {route} tool call {}", tool.name),
        raw: Some(raw.to_owned()),
    })?;
    Ok([
        Event::ToolInputEnd {
            id: tool.id.clone(),
            name: tool.name.clone(),
            provider_metadata: tool.metadata.clone(),
        },
        Event::ToolCall {
            id: tool.id,
            name: tool.name,
            input,
            provider_executed: tool.executed.then_some(true),
            provider_metadata: tool.metadata,
        },
    ])
}
