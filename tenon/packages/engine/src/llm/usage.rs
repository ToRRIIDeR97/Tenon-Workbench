use serde::Serialize;
use serde_json::Value;

use super::metadata;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub non_cached_input_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_input_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write_input_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Value::is_null")]
    pub provider_metadata: Value,
}

pub fn number(value: &Value, name: &str) -> Option<f64> {
    value.get(name)?.as_f64()
}

pub fn sum(values: &[Option<f64>]) -> Option<f64> {
    values
        .iter()
        .flatten()
        .copied()
        .reduce(|left, right| left + right)
}

impl Usage {
    pub fn from_totals(
        provider: &str,
        input: Option<f64>,
        output: Option<f64>,
        total: Option<f64>,
        cached: Option<f64>,
        reasoning: Option<f64>,
        raw: &Value,
    ) -> Usage {
        Usage {
            input_tokens: input,
            output_tokens: output,
            non_cached_input_tokens: input.map(|input| match cached {
                Some(cached) => (input - cached).max(0.0),
                None => input,
            }),
            cache_read_input_tokens: cached,
            cache_write_input_tokens: None,
            reasoning_tokens: reasoning,
            total_tokens: total.or_else(|| sum(&[input, output])),
            provider_metadata: metadata(provider, raw.clone()),
        }
    }
}
