use std::time::Duration;

use reqwest::Url;
use serde_json::Value;
use tenon_engine::llm::parse;

use super::oauth::set_field;
use super::web::Web;

const PATIENCE: Duration = Duration::from_secs(5);
const REFRESH_MARGIN_SECONDS: f64 = 300.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Need {
    Nothing,
    SignIn,
    Registration,
}

fn resource_places(url: &Url) -> Vec<String> {
    let origin = url.origin().ascii_serialization();
    let base = format!("{origin}/.well-known/oauth-protected-resource");
    match url.path().trim_end_matches('/') {
        "" => vec![base],
        path => vec![format!("{base}{path}"), base],
    }
}

fn server_places(issuer: &str) -> Vec<String> {
    let Ok(url) = Url::parse(issuer) else {
        return Vec::new();
    };
    let origin = url.origin().ascii_serialization();
    let path = url.path().trim_end_matches('/');
    let mut places = vec![
        format!("{origin}/.well-known/oauth-authorization-server{path}"),
        format!("{origin}/.well-known/openid-configuration{path}"),
    ];
    if !path.is_empty() {
        places.push(format!("{origin}{path}/.well-known/openid-configuration"));
    }
    places
}

async fn first(web: &Web, urls: &[String]) -> Option<Value> {
    for url in urls {
        let request = web.following().get(url).timeout(PATIENCE);
        let Ok(answer) = request.header("accept", "application/json").send().await else {
            continue;
        };
        if !answer.status().is_success() {
            continue;
        }
        let body = answer.text().await.ok().and_then(|body| parse(&body));
        if let Some(body) = body.filter(Value::is_object) {
            return Some(body);
        }
    }
    None
}

pub async fn probe(web: &Web, url: &Url, has_client: bool) -> Need {
    let resource = first(web, &resource_places(url)).await;
    let servers = resource
        .as_ref()
        .and_then(|found| found["authorization_servers"].as_array());
    let mut servers = servers.into_iter().flatten().filter_map(Value::as_str);
    let Some(issuer) = servers.find(|server| !server.is_empty()) else {
        return Need::Nothing;
    };
    if has_client {
        return Need::SignIn;
    }
    match first(web, &server_places(issuer)).await {
        Some(server) if !server["registration_endpoint"].is_string() => Need::Registration,
        _ => Need::SignIn,
    }
}

pub fn needs_no_probe(config: &Value, tokens: Option<&Value>, now: f64) -> bool {
    if config["oauth"] == false {
        return true;
    }
    let headers = config["headers"].as_object().into_iter().flatten();
    let mut names = headers.map(|(name, _)| name);
    if names.any(|name| name.eq_ignore_ascii_case("authorization")) {
        return true;
    }
    let Some(tokens) = tokens else {
        return false;
    };
    let refresh = tokens["refreshToken"].as_str().unwrap_or_default();
    let expires = tokens["expiresAt"].as_f64().unwrap_or(0.0);
    !refresh.is_empty() || expires == 0.0 || expires > now
}

pub fn is_expiring(tokens: &Value, now: f64) -> bool {
    let expires = tokens["expiresAt"].as_f64().unwrap_or(0.0);
    expires != 0.0 && expires - now < REFRESH_MARGIN_SECONDS
}

pub fn client_of(url: &Url, config: &Value) -> (Option<String>, Option<String>) {
    let text = |name: &str| {
        let value = config["oauth"][name].as_str();
        value.map(str::to_owned)
    };
    if let Some(id) = text("clientId").filter(|id| !id.is_empty()) {
        return (Some(id), text("clientSecret"));
    }
    let env = |name: &str| {
        let value = std::env::var(name).ok()?;
        let value = value.trim();
        (!value.is_empty()).then(|| value.to_owned())
    };
    let google = url.host_str().unwrap_or_default();
    match env("TENON_GOOGLE_CLIENT_ID") {
        Some(id) if google.ends_with(".googleapis.com") => {
            (Some(id), env("TENON_GOOGLE_CLIENT_SECRET"))
        }
        _ => (None, None),
    }
}

pub fn with_offline_access(mut url: Url) -> Url {
    if url.host_str() != Some("accounts.google.com") {
        return url;
    }
    let mut fields: Vec<(String, String)> = url.query_pairs().into_owned().collect();
    set_field(&mut fields, "access_type", "offline");
    set_field(&mut fields, "prompt", "consent");
    url.query_pairs_mut().clear().extend_pairs(fields);
    url
}
