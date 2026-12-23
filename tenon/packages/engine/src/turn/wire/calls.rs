use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::{Broken, Fresh, Step};
use crate::json::{is_js_space, js_trim};

enum Arguments {
    Unknown,
    Other,
    Open {
        stack: Vec<char>,
        quoted: bool,
        escaped: bool,
    },
    Complete,
}

impl Arguments {
    fn append(&mut self, text: &str) {
        for character in text.chars() {
            self.step(character);
        }
    }

    fn step(&mut self, character: char) {
        match self {
            Arguments::Unknown if is_js_space(character) => {}
            Arguments::Unknown => {
                *self = match character {
                    '{' | '[' => Arguments::Open {
                        stack: vec![character],
                        quoted: false,
                        escaped: false,
                    },
                    _ => Arguments::Other,
                }
            }
            Arguments::Other | Arguments::Complete => {}
            Arguments::Open {
                quoted: quoted @ true,
                escaped,
                ..
            } => match character {
                _ if *escaped => *escaped = false,
                '\\' => *escaped = true,
                '"' => *quoted = false,
                _ => {}
            },
            Arguments::Open { stack, quoted, .. } => match character {
                '"' => *quoted = true,
                '{' | '[' => stack.push(character),
                '}' | ']' => {
                    let opening = if character == '}' { '{' } else { '[' };
                    if stack.pop() != Some(opening) {
                        *self = Arguments::Other;
                    } else if stack.is_empty() {
                        *self = Arguments::Complete;
                    }
                }
                _ => {}
            },
        }
    }
}

pub struct Delta<'a> {
    pub index: Option<f64>,
    pub id: Option<&'a str>,
    pub name: Option<&'a str>,
    pub arguments: Option<&'a str>,
    pub metadata: Option<Value>,
}

struct Call {
    id: String,
    index: Option<f64>,
    name: String,
    input: String,
    state: Arguments,
    metadata: Option<Value>,
}

enum Found {
    Existing(usize),
    New,
    Ambiguous,
}

pub struct Calls {
    calls: Vec<Call>,
    by_id: HashMap<String, Vec<usize>>,
    by_index: HashMap<u64, Vec<usize>>,
    used: HashSet<String>,
    fresh: Fresh,
}

fn key(index: f64) -> u64 {
    (index + 0.0).to_bits()
}

fn filled(text: Option<&str>) -> Option<&str> {
    text.filter(|text| !js_trim(text).is_empty())
}

fn add(list: &mut Vec<usize>, call: usize) {
    if !list.contains(&call) {
        list.push(call);
    }
}

impl Calls {
    pub fn new(fresh: Fresh) -> Calls {
        Calls {
            calls: Vec::new(),
            by_id: HashMap::new(),
            by_index: HashMap::new(),
            used: HashSet::new(),
            fresh,
        }
    }

    pub fn delta(&mut self, delta: Delta, step: &mut Step) -> Result<(), Broken> {
        let (id, name) = (filled(delta.id), filled(delta.name));
        let starts = name.is_some()
            && delta
                .arguments
                .is_some_and(|text| js_trim(text).starts_with(['{', '[']));
        let call = match self.find(id, delta.index, name, starts) {
            Found::Ambiguous => return Ok(()),
            Found::New if delta.name.is_some() && name.is_none() => return Ok(()),
            Found::New => {
                let Some(name) = name else {
                    let message = "Expected 'function.name' to be a string.";
                    return Err(Broken::Text(message.to_owned()));
                };
                self.begin(id, name, delta.index, step);
                let call = self.calls.len() - 1;
                self.calls[call].metadata = delta.metadata;
                let arguments = delta.arguments.filter(|text| !text.is_empty());
                self.extend(call, arguments, step);
                call
            }
            Found::Existing(call) => {
                self.extend(call, delta.arguments, step);
                call
            }
        };
        if let Some(id) = id {
            add(self.by_id.entry(id.to_owned()).or_default(), call);
        }
        if let Some(index) = delta.index {
            add(self.by_index.entry(key(index)).or_default(), call);
        }
        Ok(())
    }

    fn begin(&mut self, id: Option<&str>, name: &str, index: Option<f64>, step: &mut Step) {
        let id = id.filter(|id| !self.used.contains(*id)).map(str::to_owned);
        let base = id.unwrap_or_else(|| (self.fresh)());
        let mut id = base.clone();
        let mut suffix = 0;
        while !self.used.insert(id.clone()) {
            suffix += 1;
            id = format!("{base}-{suffix}");
        }
        step.input_start(&id, name, None);
        self.calls.push(Call {
            id,
            index,
            name: name.to_owned(),
            input: String::new(),
            state: Arguments::Unknown,
            metadata: None,
        });
    }

    fn extend(&mut self, call: usize, arguments: Option<&str>, step: &mut Step) {
        if let Some(arguments) = arguments {
            let call = &mut self.calls[call];
            call.state.append(arguments);
            call.input.push_str(arguments);
            step.input(&call.id, arguments);
        }
    }

    fn find(
        &self,
        id: Option<&str>,
        index: Option<f64>,
        name: Option<&str>,
        starts: bool,
    ) -> Found {
        let named = |calls: &[usize]| -> Vec<usize> {
            let calls = calls.iter().copied();
            calls
                .filter(|call| name.is_none_or(|name| self.calls[*call].name == name))
                .collect()
        };
        let indexed = index.and_then(|index| self.by_index.get(&key(index)));
        let matching = indexed.map(|calls| named(calls)).unwrap_or_default();
        if let Some(id) = id {
            let Some(same) = self.by_id.get(id) else {
                return match matching.is_empty() || starts {
                    true => Found::New,
                    false => self.pick(&matching, false),
                };
            };
            if index.is_some() {
                let both: Vec<usize> = matching
                    .into_iter()
                    .filter(|call| same.contains(call))
                    .collect();
                return match self.pick(&both, starts) {
                    Found::New if name.is_some() => Found::New,
                    Found::New if indexed.is_some() => Found::Ambiguous,
                    Found::New => self.pick(same, false),
                    found => found,
                };
            }
            return self.pick(&named(same), starts && name.is_some());
        }
        if indexed.is_some() {
            return self.pick(&matching, starts);
        }
        match self.calls.len() {
            _ if name.is_some() => Found::New,
            0 => Found::New,
            1 => Found::Existing(0),
            _ => Found::Ambiguous,
        }
    }

    fn pick(&self, calls: &[usize], starts: bool) -> Found {
        let open = calls.iter().copied();
        let open =
            open.filter(|call| !starts || !matches!(self.calls[*call].state, Arguments::Complete));
        match open.collect::<Vec<_>>()[..] {
            [] => Found::New,
            [call] => Found::Existing(call),
            _ => Found::Ambiguous,
        }
    }

    pub fn end(&mut self, step: &mut Step) {
        if self.calls.iter().all(|call| call.index.is_some()) {
            self.calls.sort_by(|a, b| {
                let order = a.index.partial_cmp(&b.index);
                order.unwrap_or(std::cmp::Ordering::Equal)
            });
        }
        for call in std::mem::take(&mut self.calls) {
            step.input_end(&call.id, None);
            step.call(&call.id, &call.name, &call.input, call.metadata);
        }
    }
}
