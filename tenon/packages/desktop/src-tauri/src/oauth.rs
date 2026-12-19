use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::watch;

pub const CALLBACK: &str = "/oauth2/callback";
pub const TIMEOUT: Duration = Duration::from_secs(5 * 60);
const FAILED_PAGE: &str = "<p>Google sign-in could not be completed. You can close this window.</p>";

pub fn random_token(bytes: usize) -> String {
    let data: Vec<u8> = (0..bytes).map(|_| rand::random::<u8>()).collect();
    URL_SAFE_NO_PAD.encode(data)
}

pub fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

pub fn validate_client(client_id: &str, client_secret: &str) -> Result<(String, String), String> {
    let id = client_id.trim();
    let secret = client_secret.trim();
    if !id.ends_with(".apps.googleusercontent.com") || id.len() > 512 {
        return Err("google_client_id_invalid".into());
    }
    if secret.is_empty() || secret.len() > 512 || secret.chars().any(char::is_whitespace) {
        return Err("google_client_secret_invalid".into());
    }
    Ok((id.to_string(), secret.to_string()))
}

pub fn http() -> reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .user_agent(format!("TenonWorkbench/{}", crate::identity::version()))
                .build()
                .unwrap_or_default()
        })
        .clone()
}

pub async fn request_token(endpoint: &str, form: &[(&str, &str)]) -> Result<Value, String> {
    let response = http()
        .post(endpoint)
        .form(form)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|_| "google_token_exchange_failed".to_string())?;
    let ok = response.status().is_success();
    let value: Value = response.json().await.unwrap_or(Value::Null);
    let error = value.get("error").and_then(Value::as_str);
    let refresh = form.iter().any(|(key, value)| *key == "grant_type" && *value == "refresh_token");
    if error == Some("invalid_grant") && refresh {
        return Err("google_reconnect_required".into());
    }
    if !ok || error.is_some() {
        return Err("google_token_exchange_failed".into());
    }
    Ok(value)
}

pub struct Flow {
    pub prefix: &'static str,
    pub host: &'static str,
    pub path: &'static str,
    pub success_page: &'static str,
    pub failed_page: &'static str,
    pub csp: &'static str,
}

pub const GOOGLE: Flow = Flow {
    prefix: "google",
    host: "127.0.0.1",
    path: CALLBACK,
    success_page: "",
    failed_page: FAILED_PAGE,
    csp: "default-src 'none'; style-src 'unsafe-inline'",
};

pub struct Loopback {
    pub redirect_uri: String,
    prefix: &'static str,
    code: watch::Receiver<Option<Result<String, String>>>,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Loopback {
    pub async fn wait(&mut self, cancel: &mut watch::Receiver<bool>) -> Result<String, String> {
        let wait = async {
            loop {
                if let Some(result) = self.code.borrow().clone() {
                    return result;
                }
                if self.code.changed().await.is_err() {
                    return Err(format!("{}_oauth_cancelled", self.prefix));
                }
            }
        };
        let cancelled = async {
            loop {
                if *cancel.borrow() {
                    return;
                }
                if cancel.changed().await.is_err() {
                    std::future::pending::<()>().await;
                }
            }
        };
        tokio::select! {
            result = wait => result,
            _ = cancelled => Err(format!("{}_oauth_cancelled", self.prefix)),
            _ = tokio::time::sleep(TIMEOUT) => Err(format!("{}_oauth_timeout", self.prefix)),
        }
    }
}

impl Drop for Loopback {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }
}

fn query(target: &str) -> (String, Vec<(String, String)>) {
    let url = url::Url::parse(&format!("http://127.0.0.1{target}")).ok();
    let path = url.as_ref().map(|url| url.path().to_string()).unwrap_or_default();
    let pairs = url.map(|url| url.query_pairs().into_owned().collect()).unwrap_or_default();
    (path, pairs)
}

async fn respond(stream: &mut tokio::net::TcpStream, csp: &str, status: &str, body: &str) {
    let text = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Security-Policy: {csp}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(text.as_bytes()).await;
    let _ = stream.shutdown().await;
}

pub async fn loopback(state: String, success_page: &'static str) -> Result<Loopback, String> {
    loopback_with(state, Flow { success_page, ..GOOGLE }).await
}

pub async fn loopback_with(state: String, flow: Flow) -> Result<Loopback, String> {
    let unavailable = format!("{}_loopback_unavailable", flow.prefix);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.map_err(|_| unavailable.clone())?;
    let port = listener.local_addr().map_err(|_| unavailable)?.port();
    let Flow { prefix, host, path: callback, success_page, failed_page, csp } = flow;
    let (code_tx, code_rx) = watch::channel(None);
    let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        loop {
            let accepted = tokio::select! {
                _ = &mut stop_rx => return,
                accepted = listener.accept() => accepted,
            };
            let Ok((mut stream, _)) = accepted else { continue };
            let mut buffer = vec![0u8; 16 * 1024];
            let read = stream.read(&mut buffer).await.unwrap_or(0);
            let head = String::from_utf8_lossy(&buffer[..read]).to_string();
            let target = head.split_whitespace().nth(1).unwrap_or("/").to_string();
            let (path, pairs) = query(&target);
            let get = |key: &str| pairs.iter().find(|(name, _)| name == key).map(|(_, value)| value.clone());
            if path != callback && callback != "/" {
                respond(&mut stream, csp, "404 Not Found", "<p>Not found.</p>").await;
                continue;
            }
            if path != callback || get("state").as_deref() != Some(state.as_str()) {
                respond(&mut stream, csp, "400 Bad Request", failed_page).await;
                continue;
            }
            match (get("error"), get("code")) {
                (None, Some(code)) if !code.is_empty() => {
                    respond(&mut stream, csp, "200 OK", success_page).await;
                    let _ = code_tx.send(Some(Ok(code)));
                }
                (error, _) => {
                    respond(&mut stream, csp, "400 Bad Request", failed_page).await;
                    let reason = if error.is_some() { "oauth_denied" } else { "oauth_code_missing" };
                    let _ = code_tx.send(Some(Err(format!("{prefix}_{reason}"))));
                }
            }
        }
    });
    Ok(Loopback { redirect_uri: format!("http://{host}:{port}{callback}"), prefix, code: code_rx, stop: Some(stop_tx) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_rfc7636_challenges() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn validates_google_clients() {
        assert!(validate_client(" a.apps.googleusercontent.com ", "secret").is_ok());
        assert_eq!(validate_client("a.example.com", "secret").unwrap_err(), "google_client_id_invalid");
        assert_eq!(validate_client("a.apps.googleusercontent.com", "a b").unwrap_err(), "google_client_secret_invalid");
    }

    #[tokio::test]
    async fn loopback_accepts_only_matching_state() {
        let mut server = loopback("good".into(), "<p>ok</p>").await.unwrap();
        let base = server.redirect_uri.clone();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let wrong = client.get(format!("{base}?state=bad&code=x")).send().await.unwrap();
        assert_eq!(wrong.status(), 400);
        let right = client.get(format!("{base}?state=good&code=abc")).send().await.unwrap();
        assert_eq!(right.status(), 200);
        let (_tx, mut cancel) = watch::channel(false);
        assert_eq!(server.wait(&mut cancel).await.unwrap(), "abc");
    }
}
