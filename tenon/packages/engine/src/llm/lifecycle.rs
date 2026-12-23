use serde_json::Value;

use super::{Event, FinishReason, Usage};

#[derive(Default)]
pub struct Lifecycle {
    started: bool,
    text: Vec<String>,
    reasoning: Vec<String>,
}

fn remove(open: &mut Vec<String>, id: &str) -> Option<String> {
    let index = open.iter().position(|item| item == id)?;
    Some(open.remove(index))
}

impl Lifecycle {
    pub fn step_start(&mut self, events: &mut Vec<Event>) {
        if !self.started {
            self.started = true;
            events.push(Event::StepStart { index: 0 });
        }
    }

    pub fn text_delta(&mut self, events: &mut Vec<Event>, id: String, text: &str) {
        self.step_start(events);
        if !self.text.contains(&id) {
            self.text.push(id.clone());
            events.push(Event::TextStart {
                id: id.clone(),
                provider_metadata: None,
            });
        }
        events.push(Event::TextDelta {
            id,
            text: text.to_owned(),
            provider_metadata: None,
        });
    }

    pub fn text_end(&mut self, events: &mut Vec<Event>, id: &str) {
        if let Some(id) = remove(&mut self.text, id) {
            self.step_start(events);
            events.push(Event::TextEnd {
                id,
                provider_metadata: None,
            });
        }
    }

    pub fn reasoning_open(&self, id: &str) -> bool {
        self.reasoning.iter().any(|item| item == id)
    }

    pub fn reasoning_start(
        &mut self,
        events: &mut Vec<Event>,
        id: &str,
        provider_metadata: Option<Value>,
    ) {
        if self.reasoning_open(id) {
            return;
        }
        self.step_start(events);
        self.reasoning.push(id.to_owned());
        events.push(Event::ReasoningStart {
            id: id.to_owned(),
            provider_metadata,
        });
    }

    pub fn reasoning_delta(
        &mut self,
        events: &mut Vec<Event>,
        id: String,
        text: &str,
        provider_metadata: Option<Value>,
    ) {
        self.reasoning_start(events, &id, provider_metadata);
        events.push(Event::ReasoningDelta {
            id,
            text: text.to_owned(),
            provider_metadata: None,
        });
    }

    pub fn reasoning_end(
        &mut self,
        events: &mut Vec<Event>,
        id: &str,
        provider_metadata: Option<Value>,
    ) {
        if let Some(id) = remove(&mut self.reasoning, id) {
            self.step_start(events);
            events.push(Event::ReasoningEnd {
                id,
                provider_metadata,
            });
        }
    }

    pub fn finish(
        &mut self,
        events: &mut Vec<Event>,
        reason: FinishReason,
        usage: Option<Usage>,
        provider_metadata: Option<Value>,
    ) {
        self.step_start(events);
        events.extend(self.reasoning.drain(..).map(|id| Event::ReasoningEnd {
            id,
            provider_metadata: None,
        }));
        events.extend(self.text.drain(..).map(|id| Event::TextEnd {
            id,
            provider_metadata: None,
        }));
        events.push(Event::StepFinish {
            index: 0,
            reason,
            usage: usage.clone(),
            provider_metadata: provider_metadata.clone(),
        });
        events.push(Event::Finish {
            reason,
            usage,
            provider_metadata,
        });
        self.started = false;
    }
}
