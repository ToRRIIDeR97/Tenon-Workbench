use sha2::{Digest, Sha256};

use super::url::{strict, Url};

#[derive(Clone)]
pub struct Credentials {
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
}

const SERVICE: &str = "bedrock";
const UNSIGNED: &[&str] = &[
    "authorization",
    "content-type",
    "content-length",
    "user-agent",
    "presigned-expires",
    "expect",
    "x-amzn-trace-id",
    "range",
    "connection",
];

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn hmac(key: &[u8], message: &str) -> [u8; 32] {
    let mut block = [0; 64];
    if key.len() > block.len() {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let inner = Sha256::new()
        .chain_update(block.map(|byte| byte ^ 0x36))
        .chain_update(message);
    Sha256::new()
        .chain_update(block.map(|byte| byte ^ 0x5c))
        .chain_update(inner.finalize())
        .finalize()
        .into()
}

pub fn sign(
    url: &str,
    body: &str,
    headers: &[(String, String)],
    credentials: &Credentials,
    timestamp: &str,
) -> Option<Vec<(String, String)>> {
    let url = Url::parse(url)?;
    let mut signed: Vec<(String, String)> = headers
        .iter()
        .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    let mut set = |name: &str, value: &str| {
        signed.retain(|(known, _)| known != name && known != "host");
        signed.push((name.to_owned(), value.to_owned()));
    };
    set("content-type", "application/json");
    set("x-amz-date", timestamp);
    if let Some(token) = credentials
        .session_token
        .as_deref()
        .filter(|token| !token.is_empty())
    {
        set("x-amz-security-token", token);
    }

    let mut canonical: Vec<(&str, String)> = signed
        .iter()
        .filter(|(name, _)| !UNSIGNED.contains(&name.as_str()))
        .map(|(name, value)| {
            let words: Vec<&str> = value.split_ascii_whitespace().collect();
            (name.as_str(), words.join(" "))
        })
        .collect();
    canonical.push(("host", url.host.to_owned()));
    canonical.sort();
    let names: Vec<&str> = canonical.iter().map(|(name, _)| *name).collect();
    let names = names.join(";");
    let lines: String = canonical
        .iter()
        .map(|(name, value)| format!("{name}:{value}\n"))
        .collect();

    let mut path = String::new();
    for part in url.path.split('/').filter(|part| !part.is_empty()) {
        path.push('/');
        path.push_str(&strict(part));
    }
    if url.path.ends_with('/') || path.is_empty() {
        path.push('/');
    }
    let mut query: Vec<(String, String)> = url
        .query
        .iter()
        .filter(|(name, _)| !name.is_empty())
        .map(|(name, value)| (strict(name), strict(value)))
        .collect();
    query.sort();
    let query: Vec<String> = query
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect();

    let hash = signed
        .iter()
        .find(|(name, value)| name == "x-amz-content-sha256" && !value.is_empty())
        .map_or_else(|| hex(&Sha256::digest(body)), |(_, value)| value.to_owned());
    let request = format!(
        "POST\n{path}\n{}\n{lines}\n{names}\n{hash}",
        query.join("&")
    );

    let date = timestamp.get(..8)?;
    let scope = format!("{date}/{}/{SERVICE}/aws4_request", credentials.region);
    let message = format!(
        "AWS4-HMAC-SHA256\n{timestamp}\n{scope}\n{}",
        hex(&Sha256::digest(request))
    );
    let secret = format!("AWS4{}", credentials.secret_access_key);
    let key = [date, &credentials.region, SERVICE, "aws4_request"]
        .iter()
        .fold(secret.into_bytes(), |key, part| hmac(&key, part).to_vec());
    let signature = hex(&hmac(&key, &message));
    signed.retain(|(name, _)| name != "authorization");
    signed.push((
        "authorization".to_owned(),
        format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={names}, Signature={signature}",
            credentials.access_key_id
        ),
    ));
    Some(signed)
}
