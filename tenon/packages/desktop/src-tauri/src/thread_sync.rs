use crate::oauth;
use crate::secrets;
use crate::store::settings;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::sync::watch;

const STORE: &str = "tenon.thread-sync";
pub const DRIVE_SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
const REFRESH_MARGIN: Duration = Duration::from_secs(60);
const SUCCESS_PAGE: &str = "<p>Tenon is signed in to Google Drive. You can close this window.</p>";

struct Endpoints {
    authorize: String,
    token: String,
    revoke: String,
}

fn loopback_origin(value: Option<String>) -> Option<String> {
    let url = url::Url::parse(&value?).ok()?;
    let host = url.host_str()?;
    (url.scheme() == "http" && ["127.0.0.1", "localhost", "[::1]"].contains(&host)).then(|| url.origin().ascii_serialization())
}

fn test_origin(key: &str) -> Option<String> {
    if crate::identity::identity().packaged {
        return None;
    }
    loopback_origin(std::env::var(key).ok())
}

fn endpoints() -> Endpoints {
    match test_origin("TENON_THREAD_SYNC_OAUTH_ENDPOINT") {
        Some(origin) => Endpoints {
            authorize: format!("{origin}/authorize"),
            token: format!("{origin}/token"),
            revoke: format!("{origin}/revoke"),
        },
        None => Endpoints {
            authorize: "https://accounts.google.com/o/oauth2/v2/auth".into(),
            token: "https://oauth2.googleapis.com/token".into(),
            revoke: "https://oauth2.googleapis.com/revoke".into(),
        },
    }
}

pub fn server_env() -> Vec<(String, String)> {
    vec![("TENON_THREAD_SYNC_DRIVE_ENDPOINT".into(), test_origin("TENON_THREAD_SYNC_DRIVE_ENDPOINT").unwrap_or_default())]
}

#[derive(Default)]
struct State {
    signing_in: Option<watch::Sender<bool>>,
    error: Option<String>,
    access: Option<(String, Instant)>,
}

fn state() -> &'static Mutex<State> {
    static STATE: std::sync::OnceLock<Mutex<State>> = std::sync::OnceLock::new();
    STATE.get_or_init(Default::default)
}

fn refreshing() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(Default::default)
}

fn text(key: &str) -> Option<String> {
    settings().get_in(STORE, key).and_then(|value| value.as_str().filter(|text| !text.is_empty()).map(str::to_string))
}

fn reveal(key: &str) -> Option<String> {
    secrets::decrypt(&text(key)?).ok()
}

fn seal(key: &str, value: &str) -> Result<(), String> {
    settings().set_in(STORE, key, json!(secrets::encrypt(value)?));
    Ok(())
}

fn require_secure_storage() -> Result<(), String> {
    if secrets::available() {
        Ok(())
    } else {
        Err("secure_storage_unavailable".into())
    }
}

fn stored_key() -> Option<Vec<u8>> {
    let bytes = URL_SAFE_NO_PAD.decode(reveal("key")?).ok()?;
    (bytes.len() == 32).then_some(bytes)
}

fn checksum(key: &[u8]) -> Vec<u8> {
    Sha256::digest(key)[..4].to_vec()
}

pub fn encode_phrase(key: &[u8]) -> Result<String, String> {
    if key.len() != 32 {
        return Err("invalid_key".into());
    }
    let mut bytes = key.to_vec();
    bytes.extend(checksum(key));
    let hex = hex::encode(bytes);
    Ok(hex.as_bytes().chunks(4).map(|chunk| String::from_utf8_lossy(chunk).to_string()).collect::<Vec<_>>().join("-"))
}

pub fn decode_phrase(phrase: &str) -> Result<Vec<u8>, String> {
    let normalized = phrase.trim().to_lowercase();
    let groups: Vec<&str> = normalized.split('-').collect();
    let valid = groups.len() == 18 && groups.iter().all(|group| group.len() == 4 && group.chars().all(|c| c.is_ascii_hexdigit()));
    if !valid {
        return Err("invalid_phrase".into());
    }
    let bytes = hex::decode(groups.concat()).map_err(|_| "invalid_phrase".to_string())?;
    let (key, check) = bytes.split_at(32);
    if checksum(key) != check {
        return Err("invalid_phrase".into());
    }
    Ok(key.to_vec())
}

pub fn status() -> Value {
    let current = state().lock().expect("thread sync lock");
    json!({
        "secureStorage": secrets::available(),
        "clientId": text("clientId"),
        "signedIn": reveal("refreshToken").is_some(),
        "signingIn": current.signing_in.is_some(),
        "key": stored_key().is_some(),
        "error": current.error,
    })
}

fn forget_token() {
    settings().delete_in(STORE, "refreshToken");
    state().lock().expect("thread sync lock").access = None;
}

async fn revoke() {
    let token = reveal("refreshToken");
    forget_token();
    let Some(token) = token else { return };
    let _ = oauth::http()
        .post(endpoints().revoke)
        .form(&[("token", token.as_str())])
        .timeout(Duration::from_secs(15))
        .send()
        .await;
}

fn client() -> Option<(String, String)> {
    Some((text("clientId")?, reveal("clientSecret")?))
}

pub async fn set_client(input: &Value) -> Result<Value, String> {
    require_secure_storage()?;
    let id = input.get("clientId").and_then(Value::as_str).unwrap_or_default();
    let secret = input.get("clientSecret").and_then(Value::as_str).unwrap_or_default();
    let next = oauth::validate_client(id, secret)?;
    if client().is_some_and(|previous| previous != next) {
        revoke().await;
    }
    settings().set_in(STORE, "clientId", json!(next.0));
    seal("clientSecret", &next.1)?;
    Ok(status())
}

async fn authorize(client_id: &str, client_secret: &str, cancel: &mut watch::Receiver<bool>) -> Result<(String, String, u64), String> {
    let verifier = oauth::random_token(32);
    let state_token = oauth::random_token(24);
    let mut server = oauth::loopback(state_token.clone(), SUCCESS_PAGE).await?;
    let endpoints = endpoints();
    let mut url = url::Url::parse(&endpoints.authorize).map_err(|error| error.to_string())?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", &server.redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent")
        .append_pair("scope", DRIVE_SCOPE)
        .append_pair("state", &state_token)
        .append_pair("code_challenge", &oauth::pkce_challenge(&verifier))
        .append_pair("code_challenge_method", "S256");
    crate::platform::open_url(url.as_str())?;
    let code = server.wait(cancel).await?;
    let tokens = oauth::request_token(
        &endpoints.token,
        &[
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("code", &code),
            ("code_verifier", &verifier),
            ("grant_type", "authorization_code"),
            ("redirect_uri", &server.redirect_uri),
        ],
    )
    .await?;
    let access = tokens.get("access_token").and_then(Value::as_str);
    let refresh = tokens.get("refresh_token").and_then(Value::as_str);
    let (Some(access), Some(refresh)) = (access, refresh) else { return Err("google_refresh_token_missing".into()) };
    let scope = tokens.get("scope").and_then(Value::as_str).unwrap_or_default();
    if !scope.split_whitespace().any(|item| item == DRIVE_SCOPE) {
        return Err("google_scope_missing".into());
    }
    let expires = tokens.get("expires_in").and_then(Value::as_u64).unwrap_or(0);
    Ok((access.to_string(), refresh.to_string(), expires))
}

pub async fn sign_in() -> Result<Value, String> {
    let mut cancel = {
        let mut current = state().lock().expect("thread sync lock");
        if current.signing_in.is_some() {
            return Err("google_operation_busy".into());
        }
        let (tx, rx) = watch::channel(false);
        current.signing_in = Some(tx);
        current.error = None;
        rx
    };
    let result: Result<(), String> = async {
        require_secure_storage()?;
        let (client_id, client_secret) = client().ok_or("google_client_missing")?;
        let (access, refresh, expires) = authorize(&client_id, &client_secret, &mut cancel).await?;
        seal("refreshToken", &refresh)?;
        state().lock().expect("thread sync lock").access = Some((access, Instant::now() + Duration::from_secs(expires)));
        Ok(())
    }
    .await;
    let mut current = state().lock().expect("thread sync lock");
    current.signing_in = None;
    if let Err(error) = &result {
        current.error = Some(error.clone());
    }
    drop(current);
    result.map(|_| status())
}

pub fn cancel_sign_in() {
    if let Some(signal) = state().lock().expect("thread sync lock").signing_in.as_ref() {
        let _ = signal.send(true);
    }
}

pub async fn sign_out() -> Value {
    revoke().await;
    state().lock().expect("thread sync lock").error = None;
    status()
}

pub fn create_key() -> Result<Value, String> {
    require_secure_storage()?;
    if stored_key().is_some() {
        return Err("key_exists".into());
    }
    let key: [u8; 32] = rand::random();
    seal("key", &URL_SAFE_NO_PAD.encode(key))?;
    Ok(json!({ "phrase": encode_phrase(&key)?, "status": status() }))
}

pub fn enter_phrase(phrase: &str) -> Result<Value, String> {
    require_secure_storage()?;
    let key = decode_phrase(phrase)?;
    seal("key", &URL_SAFE_NO_PAD.encode(key))?;
    Ok(status())
}

pub fn forget_key() -> Value {
    settings().delete_in(STORE, "key");
    status()
}

async fn refresh() -> Option<String> {
    let token = reveal("refreshToken")?;
    let (client_id, client_secret) = client()?;
    let result = oauth::request_token(
        &endpoints().token,
        &[
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("refresh_token", token.as_str()),
            ("grant_type", "refresh_token"),
        ],
    )
    .await;
    let tokens = match result {
        Ok(tokens) => tokens,
        Err(error) => {
            let code = if error.starts_with("google_") { error } else { "google_unavailable".into() };
            if code == "google_reconnect_required" {
                forget_token();
            }
            state().lock().expect("thread sync lock").error = Some(code);
            return None;
        }
    };
    let access = tokens.get("access_token").and_then(Value::as_str)?.to_string();
    if let Some(rotated) = tokens.get("refresh_token").and_then(Value::as_str) {
        let _ = seal("refreshToken", rotated);
    }
    let expires = tokens.get("expires_in").and_then(Value::as_u64).unwrap_or(0);
    let mut current = state().lock().expect("thread sync lock");
    current.access = Some((access.clone(), Instant::now() + Duration::from_secs(expires)));
    current.error = None;
    Some(access)
}

async fn access_token() -> Option<String> {
    let fresh = |current: &State| {
        current
            .access
            .as_ref()
            .filter(|(_, expires)| expires.saturating_duration_since(Instant::now()) > REFRESH_MARGIN)
            .map(|(token, _)| token.clone())
    };
    if let Some(token) = fresh(&state().lock().expect("thread sync lock")) {
        return Some(token);
    }
    let _guard = refreshing().lock().await;
    if let Some(token) = fresh(&state().lock().expect("thread sync lock")) {
        return Some(token);
    }
    refresh().await
}

pub async fn bridge(route: &str) -> Value {
    if route == "sync_key" {
        let text = stored_key().map(|key| json!({ "key": URL_SAFE_NO_PAD.encode(key) }).to_string()).unwrap_or_else(|| "{}".into());
        return json!({ "text": text });
    }
    let text = access_token().await.map(|token| json!({ "token": token }).to_string()).unwrap_or_else(|| "{}".into());
    json!({ "text": text })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_recovery_phrases() {
        let key = [42u8; 32];
        let phrase = encode_phrase(&key).unwrap();
        assert_eq!(phrase.split('-').count(), 18);
        assert_eq!(decode_phrase(&format!("  {}  ", phrase.to_uppercase())).unwrap(), key.to_vec());
        let mut broken = phrase.clone();
        broken.replace_range(0..4, "ffff");
        assert_eq!(decode_phrase(&broken).unwrap_err(), "invalid_phrase");
        assert_eq!(decode_phrase("nope").unwrap_err(), "invalid_phrase");
    }

    #[test]
    fn accepts_only_loopback_test_endpoints() {
        assert_eq!(loopback_origin(Some("http://127.0.0.1:9/x".into())).as_deref(), Some("http://127.0.0.1:9"));
        assert!(loopback_origin(Some("https://127.0.0.1:9".into())).is_none());
        assert!(loopback_origin(Some("http://example.com".into())).is_none());
    }
}
