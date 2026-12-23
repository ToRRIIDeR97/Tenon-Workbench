use serde_json::Value;

use super::{Fields, Model};

pub struct Sender<'a> {
    pub session: &'a str,
    pub parent: Option<&'a str>,
    pub message: &'a str,
    pub project: Option<&'a str>,
    pub client: &'a str,
    pub version: &'a str,
}

fn filled(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}

pub fn headers(model: &Model, sender: &Sender, extra: &Fields) -> Fields {
    let own = if model.provider_id.starts_with("opencode") {
        vec![
            ("x-opencode-project", filled(sender.project)),
            ("x-opencode-session", Some(sender.session)),
            ("x-opencode-request", Some(sender.message)),
            ("x-opencode-client", Some(sender.client)),
        ]
    } else {
        vec![
            ("x-session-affinity", Some(sender.session)),
            ("X-Session-Id", Some(sender.session)),
            ("x-parent-session-id", filled(sender.parent)),
        ]
    };
    let mut out = Fields::new();
    for (name, value) in own {
        out.extend(value.map(|value| (name.to_owned(), Value::from(value))));
    }
    let agent = format!("opencode/{}", sender.version);
    out.insert("User-Agent".to_owned(), agent.into());
    for (name, value) in model.headers.iter().chain(extra) {
        out.insert(name.clone(), value.clone());
    }
    out
}
