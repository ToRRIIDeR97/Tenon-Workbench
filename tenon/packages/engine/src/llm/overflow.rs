use std::sync::LazyLock;

use regex::{RegexSet, RegexSetBuilder};

fn set(patterns: &[&str]) -> RegexSet {
    RegexSetBuilder::new(patterns)
        .case_insensitive(true)
        .build()
        .expect("fixed patterns compile")
}

static PATTERNS: LazyLock<RegexSet> = LazyLock::new(|| {
    set(&[
        r"prompt is too long",
        r"request_too_large",
        r"input is too long for requested model",
        r"exceeds the context window",
        r"exceeds (?:the )?(?:model'?s )?maximum context length(?: of [0-9,]+ tokens?|\s*\([0-9,]+\))",
        r"input token count.*exceeds the maximum",
        r"tokens in request more than max tokens allowed",
        r"maximum prompt length is [0-9]+",
        r"reduce the length of the messages",
        r"maximum context length is [0-9]+ tokens",
        r"exceeds (?:the )?maximum allowed input length of [0-9,]+ tokens?",
        r"input \([0-9]+ tokens\) is longer than the model'?s context length \([0-9]+ tokens\)",
        r"exceeds the limit of [0-9]+",
        r"exceeds the available context size",
        r"greater than the context length",
        r"context window exceeds limit",
        r"exceeded model token limit",
        r"context[_ ]length[_ ]exceeded",
        r"request entity too large",
        r"context length is only [0-9]+ tokens",
        r"input length.*exceeds.*context length",
        r"prompt too long; exceeded (?:max )?context length",
        r"too large for model with [0-9]+ maximum context length",
        r"prompt has [0-9,]+ tokens?, but the configured context size is [0-9,]+ tokens?",
        r"model_context_window_exceeded",
        r"too many tokens",
        r"token limit exceeded",
        r"^4(00|13)\s*(status code)?\s*\(no body\)",
    ])
});

static EXCLUSIONS: LazyLock<RegexSet> = LazyLock::new(|| {
    set(&[
        r"^(throttling error|service unavailable):",
        r"rate limit",
        r"too many requests",
    ])
});

pub fn is_context_overflow(message: &str) -> bool {
    !EXCLUSIONS.is_match(message) && PATTERNS.is_match(message)
}
