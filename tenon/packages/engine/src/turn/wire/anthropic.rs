use serde_json::{json, Map, Value};

use super::{read, spread, unsupported, valid, Ask, Broken, Draft, Format, Made, Step};
use crate::json::{js_trim, stringify};
use crate::llm::{FinishReason, Usage};
use crate::planner::image::base64_text;
use crate::sessions::{accept, maybe, need, Shape};
use crate::turn::truthy;

const TEXT: Shape = Shape::Text;
const NUMBER: Shape = Shape::Number;
const BOOL: Shape = Shape::Bool;
static ANY: Shape = Shape::Any;
static TEXT_REF: Shape = Shape::Text;
static NUMBER_REF: Shape = Shape::Number;
static BOOL_REF: Shape = Shape::Bool;
const RECORD: Shape = Shape::Map(&ANY);
const TEXTS: Shape = Shape::List(&TEXT_REF);
const TEXT_OR_NULL: Shape = Shape::Nullable(&TEXT_REF);
const NUMBER_OR_NULL: Shape = Shape::Nullable(&NUMBER_REF);
const BOOL_OR_NULL: Shape = Shape::Nullable(&BOOL_REF);

const BINDING: Shape = Shape::Object(&[need(
    "prefixMismatchBehavior",
    Shape::One(&["error", "drop_block"]),
)]);
const THINKING: Shape = Shape::First(&[
    Shape::Tagged(
        "type",
        &[
            (
                "adaptive",
                Shape::Object(&[
                    need("type", TEXT),
                    maybe("display", Shape::One(&["omitted", "summarized", "updates"])),
                    maybe("blockBinding", BINDING),
                ]),
            ),
            (
                "enabled",
                Shape::Object(&[need("type", TEXT), maybe("budgetTokens", NUMBER)]),
            ),
            ("disabled", Shape::Object(&[need("type", TEXT)])),
            ("between_tools", Shape::Object(&[need("type", TEXT)])),
        ],
    ),
    Shape::Object(&[need("blockBinding", BINDING)]),
]);
static SERVER: Shape = Shape::Object(&[
    need("type", Shape::One(&["url"])),
    need("name", TEXT),
    need("url", TEXT),
    maybe("authorizationToken", TEXT_OR_NULL),
    maybe("toolConfiguration", Shape::Nullable(&SERVER_TOOLS)),
]);
static SERVER_TOOLS: Shape = Shape::Object(&[
    maybe("allowedTools", Shape::Nullable(&TEXTS_REF)),
    maybe("enabled", BOOL_OR_NULL),
]);
static TEXTS_REF: Shape = TEXTS;
static SKILL: Shape = Shape::Object(&[
    need("type", Shape::One(&["anthropic", "custom"])),
    need("skillId", TEXT),
    maybe("version", TEXT),
]);
static FALLBACK: Shape = Shape::Object(&[
    need("model", TEXT),
    maybe("max_tokens", NUMBER),
    maybe("thinking", RECORD),
    maybe("output_config", RECORD),
    maybe("speed", Shape::One(&["fast", "standard"])),
]);
static SAFEGUARD: Shape = Shape::Object(&[
    need("type", Shape::One(&["dangerous_tool_use"])),
    maybe("classifierContext", RECORD),
]);
const fn counted(kinds: &'static [&'static str]) -> [crate::sessions::Field; 2] {
    [need("type", Shape::One(kinds)), need("value", NUMBER)]
}
static EITHER_COUNT: [crate::sessions::Field; 2] = counted(&["input_tokens", "tool_uses"]);
static TOKEN_COUNT: [crate::sessions::Field; 2] = counted(&["input_tokens"]);
static USE_COUNT: [crate::sessions::Field; 2] = counted(&["tool_uses"]);
static TURN_COUNT: [crate::sessions::Field; 2] = counted(&["thinking_turns"]);
static EDIT: Shape = Shape::Tagged(
    "type",
    &[
        (
            "clear_tool_uses_20250919",
            Shape::Object(&[
                need("type", TEXT),
                maybe("trigger", Shape::Object(&EITHER_COUNT)),
                maybe("keep", Shape::Object(&USE_COUNT)),
                maybe("clearAtLeast", Shape::Object(&TOKEN_COUNT)),
                maybe("clearToolInputs", BOOL),
                maybe("excludeTools", TEXTS),
            ]),
        ),
        (
            "clear_thinking_20251015",
            Shape::Object(&[
                need("type", TEXT),
                maybe(
                    "keep",
                    Shape::First(&[Shape::One(&["all"]), Shape::Object(&TURN_COUNT)]),
                ),
            ]),
        ),
        (
            "compact_20260112",
            Shape::Object(&[
                need("type", TEXT),
                maybe("trigger", Shape::Object(&TOKEN_COUNT)),
                maybe("pauseAfterCompaction", BOOL),
                maybe("instructions", TEXT),
            ]),
        ),
    ],
);
static SETTINGS: Shape = Shape::Object(&[
    maybe("sendReasoning", BOOL),
    maybe("allowInlineToolDefinitions", BOOL),
    maybe(
        "structuredOutputMode",
        Shape::One(&["outputFormat", "jsonTool", "auto"]),
    ),
    maybe("thinking", THINKING),
    maybe("disableParallelToolUse", BOOL),
    maybe(
        "cacheControl",
        Shape::Object(&[
            need("type", Shape::One(&["ephemeral"])),
            maybe("ttl", Shape::One(&["5m", "1h"])),
        ]),
    ),
    maybe("metadata", Shape::Object(&[maybe("userId", TEXT)])),
    maybe("mcpServers", Shape::List(&SERVER)),
    maybe(
        "container",
        Shape::Object(&[maybe("id", TEXT), maybe("skills", Shape::List(&SKILL))]),
    ),
    maybe("toolStreaming", BOOL),
    maybe(
        "effort",
        Shape::One(&["low", "medium", "high", "xhigh", "max"]),
    ),
    maybe(
        "taskBudget",
        Shape::Object(&[
            need("type", Shape::One(&["tokens"])),
            need("total", Shape::Natural),
            maybe("remaining", Shape::Natural),
        ]),
    ),
    maybe("speed", Shape::One(&["fast", "standard"])),
    maybe("inferenceGeo", Shape::One(&["us", "global"])),
    maybe(
        "fallbacks",
        Shape::First(&[Shape::One(&["default"]), Shape::List(&FALLBACK)]),
    ),
    maybe("anthropicBeta", TEXTS),
    maybe("safeguards", Shape::List(&SAFEGUARD)),
    maybe(
        "contextManagement",
        Shape::Object(&[need("edits", Shape::List(&EDIT))]),
    ),
]);
static SIGNED: Shape = Shape::Object(&[maybe("signature", TEXT), maybe("redactedData", TEXT)]);

#[derive(Clone, Copy, Default)]
struct Limits {
    most: f64,
    structured: bool,
    fixed_sampling: bool,
    effort_needs_thinking: bool,
    always_thinks: bool,
    adaptive_only: bool,
    free_choice_only: bool,
    between_tools: bool,
    known: bool,
}

fn follows(rest: &str, ends: &[char]) -> bool {
    rest.is_empty() || rest.starts_with(ends)
}

fn is_old(id: &str) -> bool {
    id.match_indices("claude-").any(|(at, name)| {
        let rest = &id[at + name.len()..];
        let second = rest.strip_prefix('v').unwrap_or(rest).strip_prefix('2');
        rest.strip_prefix("instant")
            .is_some_and(|rest| follows(rest, &['-']))
            || second.is_some_and(|rest| follows(rest, &['-', '.', ':']))
            || rest
                .strip_prefix('3')
                .is_some_and(|rest| follows(rest, &['-', '.']))
    })
}

fn limits(id: &str) -> Limits {
    let has = |names: &[&str]| names.iter().any(|name| id.contains(name));
    let plain = Limits {
        most: 4096.0,
        ..Limits::default()
    };
    let known = Limits {
        known: true,
        ..plain
    };
    let modern = Limits {
        most: 128_000.0,
        structured: true,
        fixed_sampling: true,
        ..known
    };
    let five = Limits {
        effort_needs_thinking: true,
        ..modern
    };
    let strict = Limits {
        always_thinks: true,
        adaptive_only: true,
        free_choice_only: true,
        ..modern
    };
    if has(&["claude-sonnet-5-5"]) {
        return Limits {
            effort_needs_thinking: true,
            between_tools: true,
            ..strict
        };
    }
    if has(&["claude-opus-5-5"]) {
        return Limits {
            effort_needs_thinking: true,
            ..strict
        };
    }
    if has(&["claude-haiku-5-5"]) {
        return Limits {
            adaptive_only: true,
            ..five
        };
    }
    if has(&["claude-opus-5"]) {
        return five;
    }
    if has(&["claude-fable-5-2", "claude-fable-5-1"]) {
        return strict;
    }
    if has(&["claude-fable-5"]) {
        return Limits {
            free_choice_only: false,
            ..strict
        };
    }
    if has(&["claude-opus-4-8", "claude-opus-4-7", "claude-sonnet-5"]) {
        return modern;
    }
    let (most, structured) = if has(&["claude-sonnet-4-6", "claude-opus-4-6"]) {
        (128_000.0, true)
    } else if has(&["claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5"]) {
        (64_000.0, true)
    } else if has(&["claude-opus-4-1"]) {
        (32_000.0, true)
    } else if has(&["claude-sonnet-4-"]) {
        (64_000.0, false)
    } else if has(&["claude-opus-4-"]) {
        (32_000.0, false)
    } else if has(&["claude-3-haiku"]) {
        (4096.0, false)
    } else if !is_old(id) && has(&["claude-"]) {
        return Limits {
            known: false,
            ..five
        };
    } else {
        return plain;
    };
    Limits {
        most,
        structured,
        ..known
    }
}

#[derive(Default)]
struct Betas(Vec<String>);

impl Betas {
    fn add(&mut self, name: &str) {
        if !self.0.iter().any(|known| known == name) {
            self.0.push(name.to_owned());
        }
    }
}

#[derive(Default)]
struct Cache(usize);

impl Cache {
    fn find(&mut self, options: &Value) -> Option<Value> {
        let own = &options["anthropic"];
        let given = Some(&own["cacheControl"]).filter(|value| !value.is_null());
        let given = given.unwrap_or(&own["cache_control"]);
        if !truthy(given) {
            return None;
        }
        self.0 += 1;
        (self.0 <= 4).then(|| given.clone())
    }

    fn mark(&mut self, block: &mut Value, control: Option<Value>) {
        if let Some(control) = control {
            block["cache_control"] = control;
        }
    }
}

fn snake(value: &Value) -> Value {
    let Some(fields) = value.as_object() else {
        return value.clone();
    };
    let renamed = fields.iter().map(|(name, value)| {
        let mut out = String::with_capacity(name.len() + 2);
        for character in name.chars() {
            if character.is_ascii_uppercase() {
                out.push('_');
            }
            out.push(character.to_ascii_lowercase());
        }
        (out, value.clone())
    });
    Value::Object(renamed.collect::<Map<_, _>>())
}

fn list(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn filled(value: &Value) -> Option<&Vec<Value>> {
    value.as_array().filter(|items| !items.is_empty())
}

fn link(data: &str) -> Option<Value> {
    let lower = data.get(..8).unwrap_or(data).to_ascii_lowercase();
    let is_link = lower.starts_with("http://") || lower.starts_with("https://");
    is_link.then(|| json!({ "type": "url", "url": data }))
}

fn file(part: &Value, betas: &mut Betas) -> Result<Value, String> {
    let media = part["mediaType"].as_str().unwrap_or_default();
    let data = part["data"].as_str().unwrap_or_default();
    let inline = |media: &str| json!({ "type": "base64", "media_type": media, "data": data });
    if media.starts_with("image/") {
        let media = if media == "image/*" {
            "image/jpeg"
        } else {
            media
        };
        let source = link(data).unwrap_or_else(|| inline(media));
        return Ok(json!({ "type": "image", "source": source }));
    }
    let source = match media {
        "application/pdf" => {
            betas.add("pdfs-2024-09-25");
            link(data).unwrap_or_else(|| inline(media))
        }
        "text/plain" => match link(data) {
            Some(source) => source,
            None => {
                let text = base64_text(data).ok_or("The string contains invalid characters.")?;
                json!({ "type": "text", "media_type": media, "data": text })
            }
        },
        _ => return Err(unsupported(&format!("media type: {media}"))),
    };
    let mut block = json!({ "type": "document", "source": source });
    if let Some(name) = part.get("filename") {
        block["title"] = name.clone();
    }
    Ok(block)
}

fn shown(item: &Value, betas: &mut Betas) -> Option<Value> {
    let inline =
        || json!({ "type": "base64", "media_type": item["mediaType"], "data": item["data"] });
    let linked = || json!({ "type": "url", "url": item["url"] });
    Some(match item["type"].as_str()? {
        "text" => json!({ "type": "text", "text": item["text"] }),
        "image-data" => json!({ "type": "image", "source": inline() }),
        "image-url" => json!({ "type": "image", "source": linked() }),
        "file-url" => json!({ "type": "document", "source": linked() }),
        "file-data" if item["mediaType"] == "application/pdf" => {
            betas.add("pdfs-2024-09-25");
            json!({ "type": "document", "source": inline() })
        }
        _ => return None,
    })
}

fn result(part: &Value, betas: &mut Betas) -> Value {
    let output = &part["output"];
    let content = match output["type"].as_str() {
        Some("content") => list(&output["value"])
            .filter_map(|item| shown(item, betas))
            .collect(),
        Some("text" | "error-text") => output["value"].clone(),
        Some("execution-denied") => {
            let reason = output["reason"].as_str();
            reason.unwrap_or("Tool call execution denied.").into()
        }
        _ => stringify(&output["value"]).into(),
    };
    let mut block =
        json!({ "type": "tool_result", "tool_use_id": part["toolCallId"], "content": content });
    if output["type"] == "error-text" || output["type"] == "error-json" {
        block["is_error"] = true.into();
    }
    block
}

fn output_options(output: &Value) -> &Value {
    if let Some(options) = output.get("providerOptions") {
        return options;
    }
    let items = (output["type"] == "content").then_some(&output["value"]);
    let mut options = items.into_iter().flat_map(list);
    options
        .find_map(|item| item.get("providerOptions").filter(|given| !given.is_null()))
        .unwrap_or(&Value::Null)
}

fn arguments(input: &Value) -> Value {
    let parsed = input.as_str().and_then(|text| read(text).ok());
    parsed
        .filter(Value::is_object)
        .unwrap_or_else(|| input.clone())
}

fn role(message: &Value) -> &str {
    match message["role"].as_str() {
        Some("tool") => "user",
        role => role.unwrap_or_default(),
    }
}

struct Writer {
    betas: Betas,
    cache: Cache,
    send_reasoning: bool,
}

impl Writer {
    fn control(&mut self, options: [&Value; 2], message: &Value, last: bool) -> Option<Value> {
        let mut found = options.into_iter().find_map(|given| self.cache.find(given));
        if found.is_none() && last {
            found = self.cache.find(&message["providerOptions"]);
        }
        found
    }

    fn user(&mut self, block: &[Value]) -> Result<Vec<Value>, String> {
        let mut content = Vec::new();
        for message in block {
            let count = list(&message["content"]).count();
            for (index, part) in list(&message["content"]).enumerate() {
                if part["type"] == "tool-approval-response" {
                    continue;
                }
                let options = [&part["providerOptions"], output_options(&part["output"])];
                let control = self.control(options, message, index + 1 == count);
                let mut converted = match part["type"].as_str() {
                    Some("text") => json!({ "type": "text", "text": part["text"] }),
                    Some("file") => file(part, &mut self.betas)?,
                    _ => result(part, &mut self.betas),
                };
                self.cache.mark(&mut converted, control);
                content.push(converted);
            }
        }
        Ok(content)
    }

    fn assistant(&mut self, block: &[Value], last: bool) -> Result<Vec<Value>, String> {
        let mut servers: Vec<&str> = Vec::new();
        let mut content = Vec::new();
        for (at, message) in block.iter().enumerate() {
            let count = list(&message["content"]).count();
            for (index, part) in list(&message["content"]).enumerate() {
                let ending = index + 1 == count;
                let options = &part["providerOptions"];
                let own = &options["anthropic"];
                let control = self.control([options, &Value::Null], message, ending);
                let id = &part["toolCallId"];
                let said = part["text"].as_str().unwrap_or_default();
                let mut converted = match part["type"].as_str() {
                    Some("text") if own["type"] == "compaction" => {
                        json!({ "type": "compaction", "content": said })
                    }
                    Some("text") => {
                        let closing = last && at + 1 == block.len() && ending;
                        let said = if closing { js_trim(said) } else { said };
                        let mut text = json!({ "type": "text", "text": said });
                        if !own["citations"].is_null() {
                            text["citations"] = own["citations"].clone();
                        }
                        text
                    }
                    Some("reasoning") => {
                        content.extend(self.reasoning(said, own)?);
                        continue;
                    }
                    Some("tool-call") if part["providerExecuted"] == true => {
                        if own["type"] != "mcp-tool-use" {
                            continue;
                        }
                        servers.extend(id.as_str());
                        if !own["serverName"].is_string() {
                            continue;
                        }
                        json!({
                            "type": "mcp_tool_use",
                            "id": id,
                            "name": part["toolName"],
                            "input": part["input"],
                            "server_name": own["serverName"],
                        })
                    }
                    Some("tool-call") => json!({
                        "type": "tool_use",
                        "id": id,
                        "name": part["toolName"],
                        "input": arguments(&part["input"]),
                    }),
                    Some("tool-result") => {
                        let output = &part["output"];
                        let failed = output["type"] == "error-json";
                        let known = id.as_str().is_some_and(|id| servers.contains(&id));
                        if !known || !(failed || output["type"] == "json") {
                            continue;
                        }
                        json!({
                            "type": "mcp_tool_result",
                            "tool_use_id": id,
                            "is_error": failed,
                            "content": output["value"],
                        })
                    }
                    _ => continue,
                };
                self.cache.mark(&mut converted, control);
                content.push(converted);
            }
        }
        for segment in content
            .split_mut(|part| part["type"] == "thinking" || part["type"] == "redacted_thinking")
        {
            segment.sort_by_key(|part| part["type"] == "tool_use");
        }
        Ok(content)
    }

    fn reasoning(&self, said: &str, own: &Value) -> Result<Option<Value>, String> {
        if !self.send_reasoning || own.is_null() {
            return Ok(None);
        }
        let own = accept(own.clone(), &SIGNED).ok_or("invalid anthropic provider options")?;
        if let Some(signature) = own.get("signature") {
            let block = json!({ "type": "thinking", "thinking": said, "signature": signature });
            return Ok(Some(block));
        }
        let hidden = own.get("redactedData");
        Ok(hidden.map(|data| json!({ "type": "redacted_thinking", "data": data })))
    }

    fn prompt(&mut self, prompt: &[Value]) -> Result<(Option<Value>, Vec<Value>), String> {
        let (mut system, mut messages) = (None, Vec::new());
        let blocks: Vec<&[Value]> = prompt.chunk_by(|a, b| role(a) == role(b)).collect();
        for (index, block) in blocks.iter().enumerate() {
            let kind = role(&block[0]);
            let content = match kind {
                "system" => {
                    let mut texts = Vec::with_capacity(block.len());
                    for message in *block {
                        let mut text = json!({ "type": "text", "text": message["content"] });
                        let control = self.cache.find(&message["providerOptions"]);
                        self.cache.mark(&mut text, control);
                        texts.push(text);
                    }
                    if system.is_none() {
                        system = Some(texts.into());
                        continue;
                    }
                    self.betas.add("mid-conversation-system-2026-04-07");
                    let texts = texts.into_iter();
                    messages.extend(texts.map(|text| json!({ "role": kind, "content": [text] })));
                    continue;
                }
                "assistant" => self.assistant(block, index + 1 == blocks.len())?,
                _ => self.user(block)?,
            };
            messages.push(json!({ "role": kind, "content": content }));
        }
        Ok((system, messages))
    }
}

fn settings(ask: &Ask) -> Result<Value, String> {
    let given = ask.options.get("anthropic");
    let Some(given) = given.filter(|given| !given.is_null()) else {
        return Ok(json!({}));
    };
    accept(given.clone(), &SETTINGS)
        .filter(|settings| {
            let total = settings["taskBudget"]["total"].as_f64();
            total.is_none_or(|total| total >= 20_000.0)
        })
        .ok_or_else(|| "invalid anthropic provider options".to_owned())
}

fn servers(settings: &Value) -> Option<Value> {
    let servers = filled(&settings["mcpServers"])?.iter();
    let servers = servers.map(|server| {
        let mut out = snake(server);
        if let Some(fields) = out.as_object_mut() {
            let tools = snake(&server["toolConfiguration"]);
            fields.shift_remove("tool_configuration");
            if !tools.is_null() {
                fields.insert("tool_configuration".to_owned(), tools);
            }
        }
        out
    });
    Some(servers.collect())
}

fn container(settings: &Value) -> Option<Value> {
    let container = settings.get("container")?;
    let Some(skills) = filled(&container["skills"]) else {
        return container.get("id").cloned();
    };
    let mut out = json!({});
    if let Some(id) = container.get("id") {
        out["id"] = id.clone();
    }
    out["skills"] = skills.iter().map(snake).collect();
    Some(out)
}

fn thinking(settings: &mut Value, limits: Limits) -> Option<Value> {
    let mut thinking = settings.get("thinking").cloned();
    let kind = |thinking: &Option<Value>| {
        let kind = thinking.as_ref()?["type"].as_str();
        kind.map(str::to_owned)
    };
    match kind(&thinking).as_deref() {
        Some("disabled") if limits.always_thinks => {
            thinking = limits
                .between_tools
                .then(|| json!({ "type": "between_tools" }));
        }
        Some("enabled") if limits.adaptive_only => {
            thinking = Some(json!({ "type": "adaptive" }));
        }
        _ => {}
    }
    let kind = kind(&thinking);
    let capped = match kind.as_deref() {
        Some("disabled") => limits.effort_needs_thinking,
        Some("between_tools") => true,
        _ => false,
    };
    if capped && (settings["effort"] == "xhigh" || settings["effort"] == "max") {
        settings["effort"] = "high".into();
    }
    let given = thinking?;
    let mut out = json!({});
    if let Some(kind) = &kind {
        out["type"] = kind.as_str().into();
    }
    if kind.as_deref() == Some("enabled") {
        let budget = given.get("budgetTokens").cloned();
        out["budget_tokens"] = budget.unwrap_or_else(|| 1024.into());
    }
    if let Some(display) = given.get("display") {
        out["display"] = display.clone();
    }
    if let Some(binding) = given.get("blockBinding") {
        out["block_binding"] = snake(binding);
    }
    Some(out)
}

fn feature_betas(settings: &Value, thinking: &Value, betas: &mut Betas) {
    if filled(&settings["mcpServers"]).is_some() {
        betas.add("mcp-client-2025-04-04");
    }
    if filled(&settings["safeguards"]).is_some() {
        betas.add("dangerous-tool-use-2026-09-03");
    }
    if let Some(management) = settings.get("contextManagement") {
        betas.add("context-management-2025-06-27");
        if list(&management["edits"]).any(|edit| edit["type"] == "compact_20260112") {
            betas.add("compact-2026-01-12");
        }
    }
    if filled(&settings["container"]["skills"]).is_some() {
        betas.add("code-execution-2025-08-25");
        betas.add("skills-2025-10-02");
        betas.add("files-api-2025-04-14");
    }
    if settings.get("taskBudget").is_some() {
        betas.add("task-budgets-2026-03-13");
    }
    if thinking["display"] == "updates" {
        betas.add("thinking-display-updates-2026-08-18");
    }
    if thinking.get("block_binding").is_some() {
        betas.add("thinking-binding-controls-2026-08-01");
    }
    if settings["speed"] == "fast" {
        betas.add("fast-mode-2026-02-01");
    }
    if settings["fallbacks"] == "default" {
        betas.add("server-side-fallback-2026-07-01");
    } else if filled(&settings["fallbacks"]).is_some() {
        betas.add("server-side-fallback-2026-06-01");
    }
}

fn tool(tool: &Value, eager: bool, strict: bool) -> Value {
    let mut out = json!({ "name": tool["name"] });
    if let Some(description) = tool.get("description") {
        out["description"] = description.clone();
    }
    out["input_schema"] = tool["inputSchema"].clone();
    if eager {
        out["eager_input_streaming"] = true.into();
    }
    if let Some(value) = tool.get("strict").filter(|_| strict) {
        out["strict"] = value.clone();
    }
    out
}

fn choice(asked: Option<&str>, settings: &Value, free_only: bool) -> Value {
    let kind = match asked {
        Some("none") => return json!({ "type": "none" }),
        Some("required") if !free_only => "any",
        _ => "auto",
    };
    let mut choice = json!({ "type": kind });
    if let Some(alone) = settings.get("disableParallelToolUse") {
        choice["disable_parallel_tool_use"] = alone.clone();
    }
    choice
}

pub fn request(ask: &Ask, vertex: bool) -> Result<Made, String> {
    let id = ask.model.api.id.as_str();
    let mut limits = limits(id);
    limits.structured &= !vertex;
    let mut settings = settings(ask)?;
    let mut writer = Writer {
        betas: Betas::default(),
        cache: Cache::default(),
        send_reasoning: settings["sendReasoning"] != false,
    };
    let (system, messages) = writer.prompt(ask.prompt)?;
    let mut betas = writer.betas;
    let thinking = thinking(&mut settings, limits);
    let shown = thinking.clone().unwrap_or_default();
    let budget = shown["budget_tokens"].as_f64().unwrap_or(0.0);
    let thinks = shown["type"].is_string() && shown["type"] != "disabled";
    let claude = limits.known || id.contains("claude-");
    let sampled = |value: Option<f64>| value.filter(|_| !limits.fixed_sampling && !thinks);
    let temperature = sampled(ask.temperature).map(|value| value.clamp(0.0, 1.0));
    let alone = !(claude && temperature.is_some());
    let mut most = ask.max_output_tokens.unwrap_or(limits.most) + budget;
    if limits.known {
        most = most.min(limits.most);
    }

    let mut output = json!({});
    for (name, from) in [("effort", "effort"), ("task_budget", "taskBudget")] {
        if let Some(value) = settings.get(from) {
            output[name] = value.clone();
        }
    }
    let given = |name: &str| settings.get(name).cloned();
    let user = settings["metadata"].get("userId");
    let safeguards = filled(&settings["safeguards"]);
    let fallbacks = given("fallbacks").filter(|value| value.is_string() || filled(value).is_some());
    let edits = settings.get("contextManagement").map(|management| {
        let edits: Value = list(&management["edits"]).map(snake).collect();
        json!({ "edits": edits })
    });

    let mut draft = Draft::default();
    draft.set("model", (!vertex).then_some(id.into()));
    draft.set("max_tokens", Some(most.into()));
    draft.set("temperature", temperature.map(Value::from));
    draft.set("top_k", sampled(ask.top_k).map(Value::from));
    let top_p = sampled(ask.top_p).filter(|_| alone);
    draft.set("top_p", top_p.map(Value::from));
    draft.set("thinking", thinking);
    let output = Some(output).filter(|output| *output != json!({}));
    draft.set("output_config", output);
    draft.set("speed", given("speed"));
    draft.set("inference_geo", given("inferenceGeo"));
    draft.set("fallbacks", fallbacks);
    draft.set("cache_control", given("cacheControl"));
    draft.set("metadata", user.map(|user| json!({ "user_id": user })));
    draft.set("mcp_servers", servers(&settings));
    draft.set("container", container(&settings));
    draft.set("system", system);
    draft.set("messages", Some(messages.into()));
    let safeguards = safeguards.map(|items| items.iter().map(snake).collect());
    draft.set("safeguards", safeguards);
    draft.set("context_management", edits);
    feature_betas(&settings, &shown, &mut betas);

    if !ask.tools.is_empty() {
        let eager = settings["toolStreaming"] != false;
        let tools = ask.tools.iter();
        let tools = tools.map(|each| tool(each, eager, limits.structured));
        draft.set("tools", Some(tools.collect()));
        let free_only = limits.free_choice_only || shown["type"] == "enabled";
        let choice = choice(ask.tool_choice, &settings, free_only);
        draft.set("tool_choice", Some(choice));
        if limits.structured {
            betas.add("structured-outputs-2025-11-13");
        }
    }
    draft.set("stream", Some(true.into()));
    if vertex {
        draft.set("anthropic_version", Some("vertex-2023-10-16".into()));
    }

    for beta in ask.beta.to_lowercase().split(',').map(js_trim) {
        if !beta.is_empty() {
            betas.add(beta);
        }
    }
    for beta in list(&settings["anthropicBeta"]).filter_map(Value::as_str) {
        betas.add(beta);
    }
    let mut headers = Vec::new();
    if !betas.0.is_empty() {
        headers.push(("anthropic-beta".to_owned(), betas.0.join(",")));
    }
    Ok(Made {
        body: stringify(&draft.done()),
        headers,
    })
}

const KIND: crate::sessions::Field = need("type", TEXT);
const PROBLEM: Shape = Shape::Object(&[need("type", TEXT), need("message", TEXT)]);
static REFUSAL: Shape =
    Shape::Object(&[need("type", Shape::One(&["error"])), need("error", PROBLEM)]);

pub fn refusal(body: Value) -> Option<String> {
    let error = accept(body, &REFUSAL)?;
    error["error"]["message"].as_str().map(str::to_owned)
}

static CHANGE: Shape =
    Shape::Object(&[need("type", TEXT), need("path", TEXT), need("reason", TEXT)]);
static CHANGES: Shape = Shape::List(&CHANGE);
static OPENING_CONTAINER: Shape = Shape::Object(&[need("expires_at", TEXT), need("id", TEXT)]);
static CONTAINER: Shape = Shape::Object(&[
    need("expires_at", TEXT),
    need("id", TEXT),
    maybe("skills", Shape::Nullable(&USED_SKILLS)),
]);
static USED_SKILLS: Shape = Shape::List(&USED_SKILL);
static USED_SKILL: Shape = Shape::Object(&[
    need("type", Shape::One(&["anthropic", "custom"])),
    need("skill_id", TEXT),
    need("version", TEXT),
]);
static STOP: Shape = Shape::Object(&[
    KIND,
    maybe("category", TEXT_OR_NULL),
    maybe("explanation", TEXT_OR_NULL),
    maybe("recommended_model", TEXT_OR_NULL),
]);
static JUDGED: Shape = Shape::Object(&[
    KIND,
    maybe("outcome", TEXT_OR_NULL),
    maybe("explanation", TEXT_OR_NULL),
]);
static JUDGED_USES: Shape = Shape::Map(&JUDGED);
static SAFEGUARD_RESULT: Shape = Shape::Object(&[
    KIND,
    need(
        "status",
        Shape::Object(&[KIND, maybe("tool_uses", Shape::Nullable(&JUDGED_USES))]),
    ),
]);
static SAFEGUARD_RESULTS: Shape = Shape::List(&SAFEGUARD_RESULT);
static THOUGHT: Shape = Shape::Object(&[maybe("thinking_tokens", NUMBER_OR_NULL)]);
static ROUND: Shape = Shape::Object(&[
    need(
        "type",
        Shape::One(&[
            "compaction",
            "message",
            "advisor_message",
            "fallback_message",
        ]),
    ),
    maybe("model", TEXT_OR_NULL),
    need("input_tokens", NUMBER),
    need("output_tokens", NUMBER),
    maybe("cache_creation_input_tokens", NUMBER_OR_NULL),
    maybe("cache_read_input_tokens", NUMBER_OR_NULL),
]);
static ROUNDS: Shape = Shape::List(&ROUND);
static MANAGED: Shape = Shape::Object(&[need("applied_edits", Shape::List(&APPLIED))]);
static APPLIED: Shape = Shape::Tagged(
    "type",
    &[
        (
            "clear_tool_uses_20250919",
            Shape::Object(&[
                KIND,
                need("cleared_tool_uses", NUMBER),
                need("cleared_input_tokens", NUMBER),
            ]),
        ),
        (
            "clear_thinking_20251015",
            Shape::Object(&[
                KIND,
                need("cleared_thinking_turns", NUMBER),
                need("cleared_input_tokens", NUMBER),
            ]),
        ),
        ("compact_20260112", Shape::Object(&[KIND])),
    ],
);
const TOOL_USE: Shape = Shape::Object(&[
    KIND,
    need("id", TEXT),
    need("name", TEXT),
    maybe("input", RECORD),
]);
static OPENING_USE: Shape = Shape::Tagged(
    "type",
    &[(
        "tool_use",
        Shape::Object(&[
            KIND,
            need("id", TEXT),
            need("name", TEXT),
            maybe("input", Shape::Any),
        ]),
    )],
);
static OPENING_USES: Shape = Shape::List(&OPENING_USE);
static SAID: Shape = Shape::First(&[
    Shape::Text,
    Shape::Object(&[need("type", Shape::One(&["text"])), need("text", TEXT)]),
]);
const BLOCK: Shape = Shape::Tagged(
    "type",
    &[
        ("text", Shape::Object(&[KIND, need("text", TEXT)])),
        ("thinking", Shape::Object(&[KIND, need("thinking", TEXT)])),
        ("tool_use", TOOL_USE),
        (
            "redacted_thinking",
            Shape::Object(&[KIND, need("data", TEXT)]),
        ),
        (
            "compaction",
            Shape::Object(&[KIND, maybe("content", TEXT_OR_NULL)]),
        ),
        (
            "mcp_tool_use",
            Shape::Object(&[
                KIND,
                need("id", TEXT),
                need("name", TEXT),
                maybe("input", Shape::Any),
                need("server_name", TEXT),
            ]),
        ),
        (
            "mcp_tool_result",
            Shape::Object(&[
                KIND,
                need("tool_use_id", TEXT),
                need("is_error", BOOL),
                need("content", Shape::List(&SAID)),
            ]),
        ),
        ("server_tool_use", Shape::Any),
        ("web_fetch_tool_result", Shape::Any),
        ("web_search_tool_result", Shape::Any),
        ("code_execution_tool_result", Shape::Any),
        ("bash_code_execution_tool_result", Shape::Any),
        ("text_editor_code_execution_tool_result", Shape::Any),
        ("tool_search_tool_result", Shape::Any),
        ("advisor_tool_result", Shape::Any),
        ("fallback", Shape::Object(&[KIND])),
    ],
);
const DELTA: Shape = Shape::Tagged(
    "type",
    &[
        (
            "input_json_delta",
            Shape::Object(&[KIND, need("partial_json", TEXT)]),
        ),
        ("text_delta", Shape::Object(&[KIND, need("text", TEXT)])),
        (
            "thinking_delta",
            Shape::Object(&[KIND, need("thinking", TEXT)]),
        ),
        (
            "signature_delta",
            Shape::Object(&[KIND, need("signature", TEXT)]),
        ),
        (
            "compaction_delta",
            Shape::Object(&[KIND, maybe("content", TEXT_OR_NULL)]),
        ),
        ("citations_delta", Shape::Any),
    ],
);
static CHUNK: Shape = Shape::Tagged(
    "type",
    &[
        (
            "message_start",
            Shape::Object(&[
                KIND,
                need(
                    "message",
                    Shape::Object(&[
                        maybe("id", TEXT_OR_NULL),
                        maybe("model", TEXT_OR_NULL),
                        maybe("role", TEXT_OR_NULL),
                        need(
                            "usage",
                            Shape::Object(&[
                                need("input_tokens", NUMBER),
                                maybe("cache_creation_input_tokens", NUMBER_OR_NULL),
                                maybe("cache_read_input_tokens", NUMBER_OR_NULL),
                            ]),
                        ),
                        maybe("content", Shape::Nullable(&OPENING_USES)),
                        maybe("stop_reason", TEXT_OR_NULL),
                        maybe("input_transformations", Shape::Nullable(&CHANGES)),
                        maybe("container", Shape::Nullable(&OPENING_CONTAINER)),
                    ]),
                ),
            ]),
        ),
        (
            "content_block_start",
            Shape::Object(&[KIND, need("index", NUMBER), need("content_block", BLOCK)]),
        ),
        (
            "content_block_delta",
            Shape::Object(&[KIND, need("index", NUMBER), need("delta", DELTA)]),
        ),
        (
            "content_block_stop",
            Shape::Object(&[KIND, need("index", NUMBER)]),
        ),
        ("error", Shape::Object(&[KIND, need("error", PROBLEM)])),
        (
            "message_delta",
            Shape::Object(&[
                KIND,
                need(
                    "delta",
                    Shape::Object(&[
                        maybe("stop_reason", TEXT_OR_NULL),
                        maybe("stop_sequence", TEXT_OR_NULL),
                        maybe("stop_details", Shape::Nullable(&STOP)),
                        maybe("safeguard_results", Shape::Nullable(&SAFEGUARD_RESULTS)),
                        maybe("container", Shape::Nullable(&CONTAINER)),
                    ]),
                ),
                need(
                    "usage",
                    Shape::Object(&[
                        maybe("input_tokens", NUMBER_OR_NULL),
                        need("output_tokens", NUMBER),
                        maybe("output_tokens_details", Shape::Nullable(&THOUGHT)),
                        maybe("cache_creation_input_tokens", NUMBER_OR_NULL),
                        maybe("cache_read_input_tokens", NUMBER_OR_NULL),
                        maybe("iterations", Shape::Nullable(&ROUNDS)),
                    ]),
                ),
                maybe("input_transformations", Shape::Nullable(&CHANGES)),
                maybe("context_management", Shape::Nullable(&MANAGED)),
            ]),
        ),
        ("message_stop", Shape::Object(&[KIND])),
        ("ping", Shape::Object(&[KIND])),
    ],
);

enum Block {
    Text,
    Reasoning,
    Call {
        id: String,
        name: String,
        input: String,
    },
}

#[derive(Default)]
pub struct Stream {
    blocks: Vec<(String, Block)>,
    thinking: bool,
    open: Option<String>,
    counts: Value,
    raw: Value,
    stop: Value,
    details: Value,
    changes: Value,
    judged: Value,
    container: Value,
    managed: Value,
    servers: Vec<(String, Value)>,
}

fn count(value: &Value) -> f64 {
    value.as_f64().unwrap_or(0.0)
}

fn some(value: &Value) -> Option<&Value> {
    Some(value).filter(|value| !value.is_null())
}

fn present(value: &Value) -> Value {
    let fields = value.as_object().into_iter().flatten();
    let fields = fields.filter(|(_, value)| !value.is_null());
    let fields = fields.map(|(name, value)| (name.clone(), value.clone()));
    Value::Object(fields.collect::<Map<_, _>>())
}

fn camel(value: &Value) -> Value {
    let fields = value.as_object().into_iter().flatten();
    let fields = fields.map(|(name, value)| {
        let mut out = String::with_capacity(name.len());
        for piece in name.split('_') {
            match piece.get(..1).filter(|_| !out.is_empty()) {
                Some(first) => {
                    out.push_str(&first.to_ascii_uppercase());
                    out.push_str(&piece[1..]);
                }
                None => out.push_str(piece),
            }
        }
        (out, value.clone())
    });
    Value::Object(fields.collect::<Map<_, _>>())
}

fn reason(raw: &Value) -> FinishReason {
    match raw.as_str() {
        Some("pause_turn" | "end_turn" | "stop_sequence") => FinishReason::Stop,
        Some("refusal") => FinishReason::ContentFilter,
        Some("tool_use") => FinishReason::ToolCalls,
        Some("max_tokens" | "model_context_window_exceeded") => FinishReason::Length,
        _ => FinishReason::Unknown,
    }
}

impl Stream {
    fn opened(&mut self, message: &Value, raw: &Value, step: &mut Step) -> Result<(), Broken> {
        let id = message.get("id").map_or("undefined".to_owned(), stringify);
        if let Some(open) = &self.open {
            if *open == id {
                return Ok(());
            }
            return Err(Broken::Text(format!(
                "Received message_start for message {id} while message {open} is still open."
            )));
        }
        step.start();
        self.open = Some(id);
        let usage = &message["usage"];
        self.counts["input_tokens"] = usage["input_tokens"].clone();
        for name in ["cache_read_input_tokens", "cache_creation_input_tokens"] {
            self.counts[name] = usage[name].clone();
        }
        self.raw = raw["message"]["usage"].clone();
        if let Some(changes) = some(&message["input_transformations"]) {
            self.changes = changes.clone();
        }
        if let Some(container) = some(&message["container"]) {
            self.container = camel(container);
            self.container["skills"] = Value::Null;
        }
        if let Some(stop) = some(&message["stop_reason"]) {
            self.stop["stop_reason"] = stop.clone();
        }
        for part in list(&message["content"]) {
            let [id, name] = ["id", "name"].map(|name| part[name].as_str().unwrap_or_default());
            let input = some(&part["input"]).map_or_else(|| "{}".to_owned(), stringify);
            step.input_start(id, name, None);
            step.input(id, &input);
            step.input_end(id, None);
            step.call(id, name, &input, None);
        }
        Ok(())
    }

    fn begin(&mut self, index: String, part: &Value, step: &mut Step) {
        let kind = part["type"].as_str().unwrap_or_default();
        if kind == "fallback" {
            return;
        }
        self.thinking = kind == "thinking";
        let text = |name: &str| part[name].as_str().unwrap_or_default();
        let block = match kind {
            "text" => {
                step.text_start(&index, None);
                Block::Text
            }
            "compaction" => {
                let kind = json!({ "anthropic": { "type": "compaction" } });
                step.text_start(&index, Some(kind));
                Block::Text
            }
            "thinking" => {
                step.reasoning_start(&index, None);
                Block::Reasoning
            }
            "redacted_thinking" => {
                let hidden = json!({ "anthropic": { "redactedData": part["data"] } });
                step.reasoning_start(&index, Some(hidden));
                Block::Reasoning
            }
            "tool_use" => {
                let input = part["input"].as_object().filter(|input| !input.is_empty());
                step.input_start(text("id"), text("name"), None);
                Block::Call {
                    id: text("id").to_owned(),
                    name: text("name").to_owned(),
                    input: input.map_or_else(String::new, |_| stringify(&part["input"])),
                }
            }
            "mcp_tool_use" => {
                let own = json!({ "type": "mcp-tool-use", "serverName": part["server_name"] });
                let own = json!({ "anthropic": own });
                self.servers.push((text("id").to_owned(), own.clone()));
                step.hosted_call(text("id"), text("name"), part["input"].clone(), Some(own));
                return;
            }
            "mcp_tool_result" => {
                let id = text("tool_use_id");
                let known = self.servers.iter().find(|(known, _)| known == id);
                let own = known.map(|(_, own)| own.clone());
                step.hosted_result(id, part["content"].clone(), own);
                return;
            }
            _ => return,
        };
        self.blocks.retain(|(known, _)| *known != index);
        self.blocks.push((index, block));
    }

    fn finished(&mut self, index: &str, step: &mut Step) -> Result<(), Broken> {
        self.thinking = false;
        let Some(at) = self.blocks.iter().position(|(known, _)| known == index) else {
            return Ok(());
        };
        match self.blocks.remove(at).1 {
            Block::Text => step.text_end(index, None),
            Block::Reasoning => step.reasoning_end(index, None),
            Block::Call { id, name, input } => {
                let input = if input.is_empty() { "{}" } else { &input };
                step.input_end(&id, None);
                step.call(&id, &name, input, None);
                Ok(())
            }
        }
    }

    fn delta(&mut self, index: &str, delta: &Value, step: &mut Step) -> Result<(), Broken> {
        let text = |name: &str| delta[name].as_str().unwrap_or_default();
        match delta["type"].as_str().unwrap_or_default() {
            "text_delta" => step.text(index, text("text"), None),
            "compaction_delta" => step.text(index, text("content"), None),
            "thinking_delta" => step.reasoning(index, text("thinking"), None),
            "signature_delta" if self.thinking => {
                let signed = json!({ "anthropic": { "signature": delta["signature"] } });
                step.reasoning(index, "", Some(signed))
            }
            "input_json_delta" => {
                let more = text("partial_json");
                let block = self.blocks.iter_mut().find(|(known, _)| known == index);
                if let Some((_, Block::Call { id, input, .. })) = block {
                    if !more.is_empty() {
                        step.input(id, more);
                        input.push_str(more);
                    }
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn counted(&mut self, chunk: &Value, raw: &Value) {
        let (delta, usage) = (&chunk["delta"], &chunk["usage"]);
        for (name, value) in usage.as_object().into_iter().flatten() {
            if !value.is_null() {
                self.counts[name] = value.clone();
            }
        }
        self.stop = delta.clone();
        self.details = some(&delta["stop_details"])
            .map(|details| camel(&present(details)))
            .unwrap_or_default();
        self.container = Value::Null;
        if let Some(container) = some(&delta["container"]) {
            self.container = camel(container);
            let skills = container["skills"].as_array();
            let skills = skills.map(|skills| skills.iter().map(camel).collect());
            self.container["skills"] = skills.unwrap_or_default();
        }
        if let Some(managed) = some(&chunk["context_management"]) {
            let edits: Value = list(&managed["applied_edits"]).map(camel).collect();
            self.managed = json!({ "appliedEdits": edits });
        }
        if let Some(changes) = some(&chunk["input_transformations"]) {
            self.changes = changes.clone();
        }
        if let Some(judged) = some(&delta["safeguard_results"]) {
            self.judged = judged.clone();
        }
        if self.raw.is_null() {
            self.raw = json!({});
        }
        spread(&mut self.raw, &raw["usage"]);
    }

    fn usage(&self) -> Usage {
        let counts = &self.counts;
        let rounds = || list(&counts["iterations"]);
        let own = |round: &&Value| round["type"] == "compaction" || round["type"] == "message";
        let split = rounds().any(|round| own(&round))
            && !rounds().any(|round| round["type"] == "fallback_message");
        let total = |name: &str| match split {
            true => rounds().filter(own).map(|round| count(&round[name])).sum(),
            false => count(&counts[name]),
        };
        let (input, output) = (total("input_tokens"), total("output_tokens"));
        let read = count(&counts["cache_read_input_tokens"]);
        let written = count(&counts["cache_creation_input_tokens"]);
        let input = input + written + read;
        Usage {
            input_tokens: Some(input),
            output_tokens: Some(output),
            cache_read_input_tokens: Some(read),
            cache_write_input_tokens: Some(written),
            reasoning_tokens: counts["output_tokens_details"]["thinking_tokens"].as_f64(),
            total_tokens: Some(input + output),
            ..Usage::default()
        }
    }

    fn metadata(&self) -> Value {
        let rounds = self.counts["iterations"].as_array().map(|rounds| {
            let rounds = rounds.iter().map(|round| {
                let mut out = present(round);
                if let Some(fields) = out.as_object_mut() {
                    fields.retain(|name, value| !name.starts_with("cache_") || truthy(value));
                }
                camel(&out)
            });
            Value::Array(rounds.collect())
        });
        let mut own = json!({
            "usage": self.raw,
            "cacheCreationInputTokens": self.counts["cache_creation_input_tokens"],
            "stopSequence": self.stop["stop_sequence"],
            "iterations": rounds,
            "container": self.container,
            "contextManagement": self.managed,
        });
        for (name, value) in [
            ("stopDetails", &self.details),
            ("inputTransformations", &self.changes),
            ("safeguardResults", &self.judged),
        ] {
            if !value.is_null() {
                own[name] = value.clone();
            }
        }
        json!({ "anthropic": own })
    }
}

impl Format for Stream {
    fn frame(&mut self, value: Value, step: &mut Step) -> Result<(), Broken> {
        let chunk = valid(&value, &CHUNK)?;
        let index = stringify(&chunk["index"]);
        match chunk["type"].as_str().unwrap_or_default() {
            "message_start" => self.opened(&chunk["message"], &value, step),
            "content_block_start" => {
                self.begin(index, &chunk["content_block"], step);
                Ok(())
            }
            "content_block_delta" => self.delta(&index, &chunk["delta"], step),
            "content_block_stop" => self.finished(&index, step),
            "message_delta" => {
                self.counted(&chunk, &value);
                Ok(())
            }
            "message_stop" => {
                self.open = None;
                let raw = &self.stop["stop_reason"];
                step.finish(reason(raw), raw.as_str(), self.usage(), self.metadata());
                Ok(())
            }
            "error" => Err(Broken::Event(chunk["error"].clone())),
            _ => Ok(()),
        }
    }

    fn end(&mut self, _: &mut Step) -> Result<(), Broken> {
        Ok(())
    }

    fn refuses_at_opening(&self) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_tables_hold() {
        let of = |id| {
            let l = limits(id);
            (l.most, l.adaptive_only, l.always_thinks, l.known)
        };
        assert_eq!(of("claude-sonnet-5-5"), (128_000.0, true, true, true));
        assert_eq!(of("claude-haiku-5-5"), (128_000.0, true, false, true));
        assert_eq!(of("claude-opus-5"), (128_000.0, false, false, true));
        assert_eq!(of("claude-sonnet-4-5"), (64_000.0, false, false, true));
        assert_eq!(of("claude-later"), (128_000.0, false, false, false));
        assert_eq!(of("claude-v2:1"), (4096.0, false, false, false));
        assert_eq!(reason(&"max_tokens".into()), FinishReason::Length);
        assert_eq!(reason(&"refusal".into()), FinishReason::ContentFilter);
        assert_eq!(reason(&Value::Null), FinishReason::Unknown);
        let mut cache = Cache::default();
        let mark = json!({ "anthropic": { "cacheControl": { "type": "ephemeral" } } });
        let kept = (0..6).filter(|_| cache.find(&mark).is_some()).count();
        assert_eq!(kept, 4);
    }
}
