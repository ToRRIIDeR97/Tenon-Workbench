use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Map, Value};

use super::transform::uses_completions;
use super::variants::encrypted_reasoning;
use super::{has_any, merged, truthy, Fields, Model};

fn sampled_gemini(id: &str) -> bool {
    static NAMED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"gemini-(?:2[.-]5|3-(?:flash|pro)|3[.-]1)(?:[.-]|$)")
            .expect("fixed pattern compiles")
    });
    static FLASH: LazyLock<Regex> =
        LazyLock::new(|| Regex::new("gemini-3[.-]5-flash").expect("fixed pattern compiles"));
    NAMED.is_match(id)
        || FLASH.find_iter(id).any(|found| {
            let rest = &id[found.end()..];
            rest.is_empty() || rest.starts_with(['.', '-']) && !rest.starts_with("-lite")
        })
}

pub fn temperature(model: &Model) -> Option<f64> {
    let id = model.api.id.to_lowercase();
    if id.contains("north-mini-code") {
        return Some(1.0);
    }
    if id.contains("claude") {
        return None;
    }
    if id.contains("gemini") {
        return sampled_gemini(&id).then_some(1.0);
    }
    if has_any(&id, &["glm-4.6", "glm-4.7", "minimax-m2"]) {
        return Some(1.0);
    }
    if !id.contains("kimi-k2") {
        return None;
    }
    let warm = has_any(&id, &["thinking", "k2.", "k2p", "k2-5"]);
    Some(if warm { 1.0 } else { 0.6 })
}

pub fn top_p(model: &Model) -> Option<f64> {
    let id = model.api.id.to_lowercase();
    if id.contains("gemini") {
        return sampled_gemini(&id).then_some(0.95);
    }
    let provider = model.provider_id.as_str();
    let own_deepseek = provider == "deepseek" || provider.starts_with("opencode");
    let named = [
        "minimax-m2",
        "kimi-k2.5",
        "kimi-k2p5",
        "kimi-k2-5",
        "deepseek-v4-flash-0731",
        "deepseek-v4-flash:0731",
    ];
    let narrowed = has_any(&id, &named) || id.contains("deepseek-v4-flash") && own_deepseek;
    narrowed.then_some(0.95)
}

pub fn top_k(model: &Model) -> Option<f64> {
    let id = model.api.id.to_lowercase();
    if id.contains("minimax-m2") {
        let newer = has_any(&id, &["m2.", "m25", "m21"]);
        return Some(if newer { 40.0 } else { 20.0 });
    }
    (id.contains("gemini") && sampled_gemini(&id)).then_some(64.0)
}

fn is_gpt_5_5_or_newer(id: &str) -> bool {
    static VERSION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"gpt-([0-9]+)\.([0-9]+)").expect("fixed pattern compiles"));
    VERSION.captures(id).is_some_and(|found| {
        let number = |at: usize| found[at].parse::<f64>().unwrap_or(f64::INFINITY);
        number(1) > 5.0 || number(1) == 5.0 && number(2) >= 5.0
    })
}

pub fn defaults(model: &Model, session: &str, provider: &Fields) -> Fields {
    let mut out = Map::new();
    let mut set = |name: &str, value: Value| drop(out.insert(name.to_owned(), value));
    let id = model.api.id.as_str();
    let lower = id.to_lowercase();
    let provider_id = model.provider_id.as_str();
    let is = |npm: &str| model.api.npm == npm;
    let reasons = model.capabilities.reasoning;
    let openai = model.npm_is(&["@ai-sdk/openai", "@ai-sdk/amazon-bedrock/mantle"]);
    let anthropic = model.npm_is(&["@ai-sdk/anthropic", "@ai-sdk/google-vertex/anthropic"]);

    if is("@ai-sdk/google-vertex/anthropic") || !id.contains("claude") && is("@ai-sdk/anthropic") {
        set("toolStreaming", false.into());
    }
    let stateless = ["@ai-sdk/github-copilot", "@ai-sdk/xai", "@ai-sdk/azure"];
    if provider_id == "openai" || openai || model.npm_is(&stateless) {
        set("store", false.into());
    }
    if model.npm_is(&["@openrouter/ai-sdk-provider", "@llmgateway/ai-sdk-provider"]) {
        set("usage", json!({ "include": true }));
        if id.contains("gemini-3") {
            set("reasoning", json!({ "effort": "high" }));
        }
    }
    let thinks_by_template = ["kimi-k2-thinking", "glm-4.6"].contains(&id);
    if provider_id == "baseten" || provider_id == "opencode" && thinks_by_template {
        set("chat_template_args", json!({ "enable_thinking": true }));
    }
    if has_any(provider_id, &["zai", "zhipuai"]) && is("@ai-sdk/openai-compatible") {
        set(
            "thinking",
            json!({ "type": "enabled", "clear_thinking": false }),
        );
    }
    if provider_id == "meta" && is("@ai-sdk/openai") {
        set("reasoningSummary", "auto".into());
        set("include", encrypted_reasoning());
    }
    if model.npm_is(&["@ai-sdk/google", "@ai-sdk/google-vertex"]) && reasons {
        let mut thinking = json!({ "includeThoughts": true });
        if id.contains("gemini-3") {
            thinking["thinkingLevel"] = "high".into();
        }
        set("thinkingConfig", thinking);
    }
    if lower.contains("minimax-m3") && is("@ai-sdk/anthropic") {
        set("thinking", json!({ "type": "adaptive" }));
    }
    if anthropic && model.is_kimi() && reasons {
        set(
            "thinking",
            json!({ "type": "adaptive", "display": "summarized" }),
        );
        set("effort", "high".into());
    }
    if provider_id == "alibaba-cn"
        && reasons
        && is("@ai-sdk/openai-compatible")
        && !lower.contains("kimi-k2-thinking")
    {
        set("enable_thinking", true.into());
    }

    let cache_key = provider.get("setCacheKey");
    let caches = cache_key != Some(&Value::Bool(false));
    let keyed = [
        "@ai-sdk/openai",
        "@ai-sdk/azure",
        "@ai-sdk/xai",
        "@ai-sdk/mistral",
        "venice-ai-sdk-provider",
    ];
    if caches && model.npm_is(&["@ai-sdk/deepinfra", "@ai-sdk/cerebras"]) {
        set("prompt_cache_key", session.into());
    } else if caches && (model.npm_is(&keyed) || cache_key == Some(&Value::Bool(true))) {
        set("promptCacheKey", session.into());
    }
    if is("@ai-sdk/gateway") {
        set("gateway", json!({ "caching": "auto" }));
    }
    if is("@ai-sdk/azure") && provider.get("useCompletionUrls").is_some_and(truthy) {
        if !is_gpt_5_5_or_newer(id) {
            set("reasoningEffort", "medium".into());
        }
        return out;
    }

    if id.contains("gpt-5") && !id.contains("gpt-5-chat") {
        if !id.contains("gpt-5-pro") {
            set("reasoningEffort", "medium".into());
            if openai || model.npm_is(&["@ai-sdk/azure", "@ai-sdk/github-copilot"]) {
                set("reasoningSummary", "auto".into());
            }
            if openai {
                set("include", encrypted_reasoning());
            }
        }
        if id.contains("gpt-5.") && !has_any(id, &["codex", "-chat"]) && openai {
            set("textVerbosity", "low".into());
        }
        if provider_id.starts_with("opencode") && caches {
            set("promptCacheKey", session.into());
            set("include", encrypted_reasoning());
            set("reasoningSummary", "auto".into());
        }
    }
    out
}

pub fn small(model: &Model) -> Fields {
    let variants = model.variants.iter().flatten();
    let first = variants.map(|(_, options)| options).next();
    let small = first
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let fields = |value: Value| value.as_object().cloned().unwrap_or_default();
    let stateless = ["@ai-sdk/openai", "@ai-sdk/github-copilot", "@ai-sdk/xai"];
    if model.provider_id == "openai" || model.npm_is(&stateless) {
        return merged(&fields(json!({ "store": false })), &small);
    }
    if !small.is_empty() {
        return small;
    }
    match model.provider_id.as_str() {
        "openrouter" | "llmgateway" if model.api.id.contains("google") => {
            fields(json!({ "reasoning": { "enabled": false } }))
        }
        "venice" => fields(json!({ "veniceParameters": { "disableThinking": true } })),
        _ => small,
    }
}

pub struct Choice<'a> {
    pub session: &'a str,
    pub provider: &'a Fields,
    pub agent: &'a Fields,
    pub variant: Option<&'a str>,
    pub small: bool,
}

pub fn resolve(model: &Model, choice: &Choice) -> Fields {
    let base = match choice.small {
        true => small(model),
        false => defaults(model, choice.session, choice.provider),
    };
    let mut options = merged(&merged(&base, &model.options), choice.agent);
    let variant = choice
        .variant
        .filter(|name| !name.is_empty() && !choice.small);
    let variant = variant.and_then(|name| model.variants.as_ref()?.get(name)?.as_object());
    if let Some(variant) = variant {
        options = merged(&options, variant);
    }
    if uses_completions(model, choice.provider, &options) {
        options.shift_remove("reasoningSummary");
        options.shift_remove("include");
    }
    options
}
