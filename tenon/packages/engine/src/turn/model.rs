use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{has_any, Fields};

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Api {
    pub id: String,
    pub url: String,
    pub npm: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct Modalities {
    pub text: bool,
    pub audio: bool,
    pub image: bool,
    pub video: bool,
    pub pdf: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Interleaved {
    Flag(bool),
    Field { field: String },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Capabilities {
    pub temperature: bool,
    pub reasoning: bool,
    pub attachment: bool,
    pub toolcall: bool,
    pub input: Modalities,
    pub output: Modalities,
    pub interleaved: Interleaved,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Limit {
    pub context: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<f64>,
    pub output: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Model {
    pub id: String,
    #[serde(rename = "providerID")]
    pub provider_id: String,
    pub api: Api,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
    pub capabilities: Capabilities,
    pub cost: Value,
    pub limit: Limit,
    pub status: String,
    pub options: Fields,
    pub headers: Fields,
    pub release_date: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variants: Option<Fields>,
}

pub const OUTPUT_TOKEN_MAX: f64 = 32_000.0;

impl Model {
    pub fn npm_is(&self, packages: &[&str]) -> bool {
        packages.contains(&self.api.npm.as_str())
    }

    pub(super) fn is_kimi(&self) -> bool {
        let named = |id: &str| has_any(&id.to_lowercase(), &["kimi", "moonshot"]);
        named(&self.provider_id)
            || named(&self.api.id)
            || has_any(
                &self.api.url.to_lowercase(),
                &[
                    "api.kimi.com",
                    "api.moonshot.ai",
                    "api.moonshot.cn",
                    "api.moonshotai.cn",
                ],
            )
    }

    pub fn max_output_tokens(&self, most: Option<f64>) -> f64 {
        let most = most.unwrap_or(OUTPUT_TOKEN_MAX);
        let limit = self.limit.output.min(most);
        if limit == 0.0 {
            most
        } else {
            limit
        }
    }
}
