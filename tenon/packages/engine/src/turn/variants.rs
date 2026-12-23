use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};

use super::model::OUTPUT_TOKEN_MAX;
use super::{has_any, whole, Fields, Model};

type Efforts = Vec<&'static str>;

const COMMON: [&str; 3] = ["low", "medium", "high"];
const OPENAI: [&str; 6] = ["none", "minimal", "low", "medium", "high", "xhigh"];

macro_rules! pattern {
    ($name:ident, $text:expr) => {
        static $name: LazyLock<Regex> =
            LazyLock::new(|| Regex::new($text).expect("fixed pattern compiles"));
    };
}

pattern!(GPT5, r"(?:^|/)gpt-5(?:[.-]|$)");
pattern!(GPT5_VERSION, r"(?:^|/)gpt-5[.-]([0-9]+)(?:[.-]|$)");
pattern!(GPT5_PRO, r"(?:^|/)gpt-5[.-]?pro(?:[.-]|$)");
pattern!(
    GPT5_VERSIONED_PRO,
    r"(?:^|/)gpt-5[.-][0-9]+[.-]pro(?:[.-]|$)"
);
pattern!(
    CLAUDE_VERSION,
    r"(?i-u)claude-(?:[a-z]+-)?([0-9]+)(?:[.-]([0-9]{1,2}))?(?:[.@-]|$)"
);
pattern!(O_SERIES, r"(?-u:\b)o[1-9]");

pub fn encrypted_reasoning() -> Value {
    json!(["reasoning.encrypted_content"])
}

fn fields(value: Value) -> Fields {
    match value {
        Value::Object(fields) => fields,
        _ => Fields::new(),
    }
}

fn each<'a>(
    efforts: impl IntoIterator<Item = &'a str>,
    settings: impl Fn(&str) -> Value,
) -> Fields {
    let efforts = efforts.into_iter();
    efforts
        .map(|effort| (effort.to_owned(), settings(effort)))
        .collect()
}

fn by_effort(effort: &str) -> Value {
    json!({ "reasoningEffort": effort })
}

fn with_summary(effort: &str) -> Value {
    json!({
        "reasoningEffort": effort,
        "reasoningSummary": "auto",
        "include": encrypted_reasoning(),
    })
}

fn thoughts(name: &str, value: impl Into<Value>) -> Value {
    let mut config = json!({ "includeThoughts": true });
    config[name] = value.into();
    json!({ "thinkingConfig": config })
}

fn budget(tokens: f64) -> Value {
    json!({ "thinking": { "type": "enabled", "budgetTokens": whole(tokens) } })
}

fn gpt5_version(id: &str) -> Option<f64> {
    let version = GPT5_VERSION.captures(id)?[1].parse::<f64>().ok();
    version.filter(|&version| version != 0.0)
}

fn versioned_gpt5(id: &str) -> Option<Efforts> {
    if GPT5_VERSIONED_PRO.is_match(id) {
        return Some(vec!["medium", "high", "xhigh"]);
    }
    let mut efforts = vec!["none", "low", "medium", "high"];
    if gpt5_version(id)? != 1.0 {
        efforts.push("xhigh");
    }
    Some(efforts)
}

fn codex(id: &str) -> Option<Efforts> {
    if !GPT5.is_match(id) || !id.contains("codex") {
        return None;
    }
    let version = gpt5_version(id).unwrap_or(0.0);
    Some(if version >= 3.0 {
        vec!["none", "low", "medium", "high", "xhigh"]
    } else if id.contains("codex-max") || version >= 2.0 {
        vec!["low", "medium", "high", "xhigh"]
    } else {
        COMMON.to_vec()
    })
}

fn gpt5_chat(id: &str) -> Option<Efforts> {
    if !GPT5.is_match(id) || !id.contains("-chat") {
        return None;
    }
    Some(gpt5_version(id).map(|_| "medium").into_iter().collect())
}

fn known_openai(id: &str) -> Option<Efforts> {
    gpt5_chat(id)
        .or_else(|| GPT5_PRO.is_match(id).then(|| vec!["high"]))
        .or_else(|| codex(id))
        .or_else(|| versioned_gpt5(id))
}

fn openai(id: &str, released: &str) -> Efforts {
    let id = id.to_lowercase();
    if id.contains("deep-research") {
        return vec!["medium"];
    }
    known_openai(&id).unwrap_or_else(|| {
        let mut efforts = Vec::new();
        if released >= "2025-11-13" {
            efforts.push("none");
        }
        if GPT5.is_match(&id) {
            efforts.push("minimal");
        }
        efforts.extend(COMMON);
        if released >= "2025-12-04" {
            efforts.push("xhigh");
        }
        efforts
    })
}

fn openai_compatible(id: &str) -> Efforts {
    known_openai(&id.to_lowercase()).unwrap_or_else(|| OPENAI.to_vec())
}

fn is_modern_claude(id: &str) -> bool {
    if !id.to_lowercase().contains("claude-") {
        return false;
    }
    let Some(version) = CLAUDE_VERSION.captures(id) else {
        return true;
    };
    let number = |at: usize| {
        let found = version.get(at);
        found.map_or(0.0, |found| found.as_str().parse().unwrap_or(0.0))
    };
    number(1) > 4.0 || number(1) == 4.0 && number(2) >= 7.0
}

fn is_opus_4_5(id: &str) -> bool {
    has_any(id, &["opus-4-5", "opus-4.5"])
}

fn adaptive(id: &str) -> Option<Efforts> {
    if is_modern_claude(id) {
        return Some(vec!["low", "medium", "high", "xhigh", "max"]);
    }
    let named = [
        "opus-4-6",
        "opus-4.6",
        "4-6-opus",
        "4.6-opus",
        "sonnet-4-6",
        "sonnet-4.6",
        "4-6-sonnet",
        "4.6-sonnet",
    ];
    has_any(id, &named).then(|| vec!["low", "medium", "high", "max"])
}

fn adaptive_thinking(id: &str) -> Value {
    match is_modern_claude(id) {
        true => json!({ "type": "adaptive", "display": "summarized" }),
        false => json!({ "type": "adaptive" }),
    }
}

fn adaptive_bedrock(id: &str, effort: &str) -> Value {
    let mut config = json!({ "type": "adaptive", "maxReasoningEffort": effort });
    if is_modern_claude(id) {
        config["display"] = "summarized".into();
    }
    json!({ "reasoningConfig": config })
}

fn half_output(model: &Model) -> f64 {
    (model.limit.output / 2.0 - 1.0).floor().min(16_000.0)
}

fn opus_4_5(model: &Model, effort: &str) -> Value {
    let mut settings = budget(half_output(model));
    settings["effort"] = effort.into();
    settings
}

fn gemini_budget_max(id: &str) -> i64 {
    let pro = id.contains("2.5") && id.contains("pro") && !id.contains("flash");
    if pro {
        32_768
    } else {
        24_576
    }
}

fn gemini_budgets(id: &str) -> Fields {
    fields(json!({
        "high": thoughts("thinkingBudget", 16000),
        "max": thoughts("thinkingBudget", gemini_budget_max(id)),
    }))
}

fn gemini(id: &str) -> Fields {
    let id = id.to_lowercase();
    if id.contains("2.5") {
        return gemini_budgets(&id);
    }
    let levels: &[&str] = if !id.contains("gemini-3") {
        &["low", "high"]
    } else if id.contains("flash-image") {
        &["minimal", "high"]
    } else if id.contains("pro-image") {
        &["high"]
    } else if id.contains("flash") {
        &["minimal", "low", "medium", "high"]
    } else {
        &COMMON
    };
    each(levels.iter().copied(), |level| {
        thoughts("thinkingLevel", level)
    })
}

fn sap(model: &Model, id: &str) -> Fields {
    let settings = if id.contains("anthropic") {
        match adaptive(&model.api.id) {
            Some(efforts) => each(efforts, |effort| {
                json!({
                    "thinking": adaptive_thinking(&model.api.id),
                    "output_config": { "effort": effort },
                })
            }),
            None => fields(json!({
                "high": { "thinking": { "type": "enabled", "budget_tokens": 16000 } },
                "max": { "thinking": { "type": "enabled", "budget_tokens": 31999 } },
            })),
        }
    } else if id.contains("gemini") && id.contains("2.5") {
        gemini(&model.api.id)
    } else {
        let efforts = match id.contains("gpt") || O_SERIES.is_match(id) {
            true => openai(id, &model.release_date),
            false => COMMON.to_vec(),
        };
        each(efforts, |effort| json!({ "reasoning_effort": effort }))
    };
    let wrap = |(name, settings)| (name, json!({ "modelParams": settings }));
    settings.into_iter().map(wrap).collect()
}

fn gateway(id: &str) -> Fields {
    if id.contains("anthropic") {
        return match adaptive(id) {
            Some(efforts) => each(
                efforts,
                |effort| json!({ "thinking": adaptive_thinking(id), "effort": effort }),
            ),
            None => fields(json!({ "high": budget(16_000.0), "max": budget(31_999.0) })),
        };
    }
    if !id.contains("google") {
        return each(openai_compatible(id), by_effort);
    }
    if id.contains("2.5") {
        return gemini_budgets(&id.to_lowercase());
    }
    each(
        ["low", "high"],
        |effort| json!({ "includeThoughts": true, "thinkingLevel": effort }),
    )
}

fn copilot(model: &Model, id: &str) -> Fields {
    if model.id.contains("gemini") {
        return Fields::new();
    }
    if model.id.contains("claude") {
        return each(COMMON, by_effort);
    }
    let newer = has_any(id, &["5.1-codex-max", "5.2", "5.3"])
        || id.contains("gpt-5") && model.release_date.as_str() >= "2025-12-04";
    each(
        COMMON.into_iter().chain(newer.then_some("xhigh")),
        with_summary,
    )
}

fn anthropic(model: &Model) -> Fields {
    let id = model.api.id.as_str();
    if let Some(mut efforts) = adaptive(id) {
        if model.provider_id == "github-copilot" {
            if id.contains("opus-4.7") {
                efforts = vec!["medium"];
            }
            efforts.retain(|effort| !["max", "xhigh"].contains(effort));
        }
        return each(
            efforts,
            |effort| json!({ "thinking": adaptive_thinking(id), "effort": effort }),
        );
    }
    if is_opus_4_5(id) {
        return each(COMMON, |effort| opus_4_5(model, effort));
    }
    fields(json!({
        "high": budget(half_output(model)),
        "max": budget((model.limit.output - 1.0).min(31_999.0)),
    }))
}

fn bedrock(id: &str) -> Fields {
    if let Some(efforts) = adaptive(id) {
        return each(efforts, |effort| adaptive_bedrock(id, effort));
    }
    if id.contains("anthropic") {
        let enabled = |tokens: i64| json!({ "reasoningConfig": { "type": "enabled", "budgetTokens": tokens } });
        return fields(json!({ "high": enabled(16000), "max": enabled(31999) }));
    }
    each(
        COMMON,
        |effort| json!({ "reasoningConfig": { "type": "enabled", "maxReasoningEffort": effort } }),
    )
}

pub fn from_name(model: &Model) -> Fields {
    let none = Fields::new();
    if !model.capabilities.reasoning {
        return none;
    }
    let id = model.id.to_lowercase();
    let api = model.api.id.to_lowercase();
    let npm = model.api.npm.as_str();
    let glm52 = ["glm-5.2", "glm-5-2", "glm-5p2"];
    let glm52 = has_any(&id, &glm52) || has_any(&api, &glm52);
    if api.contains("minimax-m3")
        && ["@ai-sdk/anthropic", "@ai-sdk/openai-compatible"].contains(&npm)
    {
        if ["nvidia", "lilac"].contains(&model.provider_id.as_str()) {
            return fields(json!({
                "none": { "chat_template_kwargs": { "thinking_mode": "disabled" } },
                "thinking": { "chat_template_kwargs": { "thinking_mode": "enabled" } },
            }));
        }
        return fields(json!({
            "none": { "thinking": { "type": "disabled" } },
            "thinking": { "thinking": { "type": "adaptive" } },
        }));
    }
    match npm {
        "@openrouter/ai-sdk-provider" if glm52 => {
            return each(
                ["high", "xhigh"],
                |effort| json!({ "reasoning": { "effort": effort } }),
            );
        }
        "@ai-sdk/openai-compatible" if glm52 => return each(["high", "max"], by_effort),
        "@ai-sdk/anthropic" if glm52 => {
            return each(["high", "max"], |effort| json!({ "effort": effort }));
        }
        "@ai-sdk/anthropic" | "@ai-sdk/google-vertex/anthropic" if model.is_kimi() => {
            return each(
                ["low", "medium", "high", "xhigh", "max"],
                |effort| json!({ "thinking": { "type": "adaptive", "display": "summarized" }, "effort": effort }),
            );
        }
        _ => {}
    }
    let fixed = [
        "deepseek-chat",
        "deepseek-reasoner",
        "deepseek-r1",
        "deepseek-v3",
        "minimax",
        "kimi",
        "k2p",
        "qwen",
        "big-pickle",
    ];
    if has_any(&id, &fixed) || id.contains("glm") && !glm52 {
        return none;
    }
    let reasoning = |effort: &str| json!({ "reasoning": { "effort": effort } });
    if id.contains("grok-3-mini") {
        return match npm {
            "@openrouter/ai-sdk-provider" => each(["low", "high"], reasoning),
            _ => each(["low", "high"], by_effort),
        };
    }
    match npm {
        "@openrouter/ai-sdk-provider" => {
            let efforts = match model.api.id.starts_with("openai/") || id.contains("gpt") {
                true => openai_compatible(&model.api.id),
                false => COMMON.to_vec(),
            };
            each(efforts, reasoning)
        }
        "ai-gateway-provider" if model.api.id.starts_with("openai/") => {
            each(openai(&model.api.id, &model.release_date), by_effort)
        }
        "ai-gateway-provider" => each(COMMON, by_effort),
        "@ai-sdk/gateway" => gateway(&model.api.id),
        "@ai-sdk/github-copilot" => copilot(model, &id),
        "@ai-sdk/cerebras"
        | "@ai-sdk/togetherai"
        | "@ai-sdk/xai"
        | "@ai-sdk/deepinfra"
        | "venice-ai-sdk-provider"
        | "@ai-sdk/openai-compatible" => {
            if api.contains("north-mini-code") {
                return each(["none", "high"], by_effort);
            }
            let max = api.contains("deepseek-v4").then_some("max");
            each(COMMON.into_iter().chain(max), by_effort)
        }
        "@ai-sdk/azure" if id == "o1-mini" => none,
        "@ai-sdk/azure" => each(openai(&id, &model.release_date), with_summary),
        "@ai-sdk/amazon-bedrock/mantle" | "@ai-sdk/openai" if model.provider_id == "meta" => {
            each(OPENAI, with_summary)
        }
        "@ai-sdk/amazon-bedrock/mantle" | "@ai-sdk/openai" => {
            each(openai(&model.api.id, &model.release_date), with_summary)
        }
        "@ai-sdk/anthropic" | "@ai-sdk/google-vertex/anthropic" => anthropic(model),
        "@ai-sdk/amazon-bedrock" => bedrock(&model.api.id),
        "@ai-sdk/google-vertex" | "@ai-sdk/google" => gemini(&model.api.id),
        "@ai-sdk/mistral" => {
            let named = [
                "mistral-small-2603",
                "mistral-small-latest",
                "mistral-medium-3.5",
                "mistral-medium-2604",
            ];
            each(has_any(&api, &named).then_some("high"), by_effort)
        }
        "@ai-sdk/groq" => each(["none"].into_iter().chain(COMMON), by_effort),
        "@jerome-benoit/sap-ai-provider-v2" => sap(model, &id),
        _ => none,
    }
}

fn effort_settings(model: &Model, effort: &str) -> Option<Value> {
    let api = model.api.id.as_str();
    Some(match model.api.npm.as_str() {
        "@openrouter/ai-sdk-provider" => json!({ "reasoning": { "effort": effort } }),
        "@ai-sdk/anthropic" | "@ai-sdk/google-vertex/anthropic" => {
            if is_opus_4_5(api) {
                opus_4_5(model, effort)
            } else if model.is_kimi() {
                json!({ "thinking": { "type": "adaptive", "display": "summarized" }, "effort": effort })
            } else if adaptive(api).is_some() {
                json!({ "thinking": adaptive_thinking(api), "effort": effort })
            } else {
                json!({ "effort": effort })
            }
        }
        "@ai-sdk/google" | "@ai-sdk/google-vertex" => thoughts("thinkingLevel", effort),
        "@ai-sdk/amazon-bedrock" => {
            if adaptive(api).is_some() {
                adaptive_bedrock(api, effort)
            } else if is_opus_4_5(api) {
                json!({
                    "reasoningConfig": {
                        "type": "enabled",
                        "budgetTokens": whole(half_output(model)),
                        "maxReasoningEffort": effort,
                    },
                })
            } else if api.contains("anthropic") {
                return None;
            } else {
                json!({ "reasoningConfig": { "type": "enabled", "maxReasoningEffort": effort } })
            }
        }
        "@ai-sdk/gateway" if model.id.contains("anthropic") => {
            json!({ "thinking": { "type": "adaptive", "display": "summarized" }, "effort": effort })
        }
        "@ai-sdk/gateway" if model.id.contains("google") => thoughts("thinkingLevel", effort),
        "@ai-sdk/github-copilot" if model.id.contains("gemini") => return None,
        "@ai-sdk/github-copilot" if model.id.contains("claude") => by_effort(effort),
        "@ai-sdk/github-copilot"
        | "@ai-sdk/openai"
        | "@ai-sdk/amazon-bedrock/mantle"
        | "@ai-sdk/azure" => with_summary(effort),
        "@jerome-benoit/sap-ai-provider-v2" if model.id.contains("anthropic") => json!({
            "modelParams": {
                "thinking": { "type": "adaptive", "display": "summarized" },
                "output_config": { "effort": effort },
            },
        }),
        "@jerome-benoit/sap-ai-provider-v2" => {
            json!({ "modelParams": { "reasoning_effort": effort } })
        }
        "@ai-sdk/gateway"
        | "@ai-sdk/openai-compatible"
        | "@ai-sdk/xai"
        | "@ai-sdk/mistral"
        | "@ai-sdk/groq"
        | "@ai-sdk/cerebras"
        | "@ai-sdk/deepinfra"
        | "@ai-sdk/togetherai"
        | "venice-ai-sdk-provider"
        | "ai-gateway-provider"
        | "merge-gateway-ai-sdk-provider" => by_effort(effort),
        _ => return None,
    })
}

fn budget_settings(model: &Model, tokens: f64) -> Option<Value> {
    let whole = whole(tokens);
    Some(match model.api.npm.as_str() {
        "@openrouter/ai-sdk-provider" => json!({ "reasoning": { "max_tokens": whole } }),
        "@ai-sdk/anthropic" | "@ai-sdk/google-vertex/anthropic" => budget(tokens),
        "@ai-sdk/google" | "@ai-sdk/google-vertex" => thoughts("thinkingBudget", whole),
        "@ai-sdk/amazon-bedrock" => {
            json!({ "reasoningConfig": { "type": "enabled", "budgetTokens": whole } })
        }
        "@ai-sdk/gateway" if model.id.contains("anthropic") => budget(tokens),
        "@ai-sdk/gateway" if model.id.contains("google") => thoughts("thinkingBudget", whole),
        "@ai-sdk/cohere" => json!({ "thinking": { "type": "enabled", "tokenBudget": whole } }),
        "@ai-sdk/alibaba" => json!({ "enableThinking": true, "thinkingBudget": whole }),
        "@jerome-benoit/sap-ai-provider-v2" if model.id.contains("anthropic") => {
            json!({ "modelParams": { "thinking": { "type": "enabled", "budget_tokens": whole } } })
        }
        "@jerome-benoit/sap-ai-provider-v2" if model.id.contains("gemini") => {
            json!({ "modelParams": thoughts("thinkingBudget", whole) })
        }
        _ => return None,
    })
}

fn toggle(model: &Model) -> Fields {
    fields(match model.api.npm.as_str() {
        "@ai-sdk/alibaba" => {
            json!({ "none": { "enableThinking": false }, "high": { "enableThinking": true } })
        }
        "@ai-sdk/cohere" => json!({
            "none": { "thinking": { "type": "disabled" } },
            "high": { "thinking": { "type": "enabled" } },
        }),
        _ => Value::Null,
    })
}

pub fn from_catalog(options: Option<&[Value]>, model: &Model) -> Option<Fields> {
    let options = options?;
    if options.is_empty() {
        return Some(Fields::new());
    }
    let find = |kind: &str| options.iter().find(|option| option["type"] == kind);
    if let Some(effort) = find("effort") {
        let values = effort["values"].as_array().into_iter().flatten();
        let named = values.filter_map(|value| match value {
            Value::Null => Some("none"),
            value => value.as_str(),
        });
        let settings = named.filter_map(|id| Some((id.to_owned(), effort_settings(model, id)?)));
        return Some(settings.collect());
    }
    let mut out = match find("toggle") {
        Some(_) => toggle(model),
        None => Fields::new(),
    };
    if let Some(limits) = find("budget_tokens") {
        let most = limits["max"].as_f64().unwrap_or(f64::INFINITY);
        let most = most
            .min(model.limit.output - 1.0)
            .min(OUTPUT_TOKEN_MAX - 1.0);
        if most > 0.0 {
            let least = limits["min"].as_f64().unwrap_or(0.0);
            let high = ((most + 1.0) / 2.0).floor().max(least).min(most);
            for (name, tokens) in [("high", high), ("max", most)] {
                let settings = budget_settings(model, tokens);
                out.extend(settings.map(|settings| (name.to_owned(), settings)));
            }
        }
    }
    (!out.is_empty()).then_some(out)
}
