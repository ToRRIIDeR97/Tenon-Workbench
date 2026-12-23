use std::collections::HashSet;
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde_json::{json, Map, Value};

use super::failure::Failure;
use super::session::{Client, Limits};
use super::shape::{self, Shape, OBJECT_SCHEMA};

const LIST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_PAGES: usize = 1000;

static SCHEMA_PROBLEM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)can't resolve reference|resolves to more than one schema|outputSchema|schema.*reference|reference.*schema")
        .expect("a fixed pattern")
});

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum List {
    Tools,
    Prompts,
    Resources,
    Templates,
}

impl List {
    fn parts(self) -> (&'static str, &'static str, &'static str, &'static Shape) {
        match self {
            Self::Tools => ("tools", "tools/list", "tools", &shape::TOOLS),
            Self::Prompts => ("prompts", "prompts/list", "prompts", &shape::PROMPTS),
            Self::Resources => (
                "resources",
                "resources/list",
                "resources",
                &shape::RESOURCES,
            ),
            Self::Templates => (
                "resources",
                "resources/templates/list",
                "resourceTemplates",
                &shape::TEMPLATES,
            ),
        }
    }
}

pub fn clean(name: &str) -> String {
    let keep = |unit: u16| {
        let letter = u8::try_from(unit).map(char::from).ok();
        letter
            .filter(|letter| letter.is_ascii_alphanumeric() || matches!(letter, '_' | '-'))
            .unwrap_or('_')
    };
    name.encode_utf16().map(keep).collect()
}

pub fn tool_name(server: &str, tool: &str) -> String {
    format!("{}_{}", clean(server), clean(tool))
}

pub fn input_schema(tool: &Value) -> Value {
    let mut schema = tool["inputSchema"].clone();
    schema["type"] = "object".into();
    if schema["properties"].is_null() {
        schema["properties"] = json!({});
    }
    schema["additionalProperties"] = false.into();
    schema
}

fn mentions_output(result: &Value) -> bool {
    let tools = result["tools"].as_array().into_iter().flatten();
    let mut outputs = tools.filter_map(|tool| tool.get("outputSchema"));
    outputs.any(|output| OBJECT_SCHEMA.read(output).is_none())
}

async fn page_of_tools(
    client: &Client,
    params: Option<Value>,
    limits: Limits,
) -> Result<Value, Failure> {
    const METHOD: &str = "tools/list";
    let first = params.is_none();
    let listed = client.raw(METHOD, params.clone(), limits).await;
    let retry = match listed {
        Ok(result) => match shape::TOOLS.read(&result) {
            Some(page) => {
                let tools = page["tools"].as_array().map(Vec::as_slice);
                if client.learn(tools.unwrap_or_default(), first).is_ok() {
                    return Ok(page);
                }
                true
            }
            None => mentions_output(&result),
        },
        Err(failure) if SCHEMA_PROBLEM.is_match(&failure.to_string()) => true,
        Err(failure) => return Err(failure),
    };
    if !retry {
        return Err(Failure::plain("The server sent an invalid list of tools"));
    }
    client
        .request(METHOD, params, &shape::LENIENT_TOOLS, limits)
        .await
}

pub async fn all(
    client: &Client,
    list: List,
    timeout: Option<Duration>,
) -> Result<Vec<Value>, Failure> {
    let (ability, method, field, shape) = list.parts();
    if !client.has(ability) {
        return Ok(Vec::new());
    }
    let limits = Limits {
        timeout,
        follows_progress: false,
    };
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_PAGES {
        let params = cursor.take().map(|cursor| json!({ "cursor": cursor }));
        let mut page = if list == List::Tools {
            page_of_tools(client, params, limits).await?
        } else {
            client.request(method, params, shape, limits).await?
        };
        if let Value::Array(items) = page[field].take() {
            found.extend(items);
        }
        let Some(next) = page["nextCursor"].as_str() else {
            return Ok(found);
        };
        if !seen.insert(next.to_owned()) {
            let message = format!("MCP list returned duplicate cursor: {next}");
            return Err(Failure::plain(message));
        }
        cursor = Some(next.to_owned());
    }
    Err(Failure::plain(format!(
        "MCP list exceeded {MAX_PAGES} pages"
    )))
}

pub async fn tools(client: &Client, timeout: Option<Duration>) -> Option<Vec<Value>> {
    let timeout = timeout.unwrap_or(LIST_TIMEOUT);
    all(client, List::Tools, Some(timeout)).await.ok()
}

pub fn keyed(server: &str, list: List, items: Vec<Value>) -> Map<String, Value> {
    let address = server.replace('%', "%25").replace(':', "%3A");
    let items = items.into_iter().map(|mut item| {
        let field = |name: &str| item[name].as_str().unwrap_or_default();
        let key = match list {
            List::Resources => format!("{address}:{}", field("uri")),
            List::Templates => format!("{address}:{}", field("uriTemplate")),
            List::Tools | List::Prompts => {
                format!("{}:{}", clean(server), clean(field("name")))
            }
        };
        item["client"] = server.into();
        (key, item)
    });
    items.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_safe_names() {
        assert_eq!(tool_name("my server", "do.it"), "my_server_do_it");
        assert_eq!(clean("a😀-b_9"), "a__-b_9");
        let item = json!({ "name": "x y", "uri": "file:///a" });
        let keys = |list| keyed("a:b%", list, vec![item.clone()]);
        assert!(keys(List::Resources).contains_key("a%3Ab%25:file:///a"));
        assert!(keys(List::Prompts).contains_key("a_b_:x_y"));
    }
}
