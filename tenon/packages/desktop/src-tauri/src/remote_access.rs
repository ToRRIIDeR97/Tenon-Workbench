use crate::store::settings;
use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderName, HeaderValue};
use hyper::{Request, Response, StatusCode};
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde_json::{json, Value};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

pub const DEFAULT_PORT: u16 = 47100;
const STORE: &str = "tenon.remote-access";
pub const PHONE_ORIGINS: [&str; 3] = ["capacitor://localhost", "https://localhost", "http://localhost"];
const HOP_BY_HOP: [&str; 9] = [
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding",
    "upgrade", "host",
];

type Body = BoxBody<Bytes, hyper::Error>;

#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub enabled: bool,
    pub address: String,
    pub port: i64,
}

pub fn lan_addresses(entries: &[(String, IpAddr)]) -> Vec<Value> {
    let keep = |ip: &IpAddr| match ip {
        IpAddr::V4(v4) => !v4.is_loopback(),
        IpAddr::V6(v6) => !v6.is_loopback() && (v6.segments()[0] & 0xffc0) != 0xfe80,
    };
    let v4 = entries.iter().filter(|(_, ip)| ip.is_ipv4() && keep(ip));
    let v6 = entries.iter().filter(|(_, ip)| ip.is_ipv6() && keep(ip));
    v4.chain(v6).map(|(name, ip)| json!({ "address": ip.to_string(), "name": name })).collect()
}

fn interfaces() -> Vec<(String, IpAddr)> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|iface| !iface.is_loopback())
        .map(|iface| (iface.name.clone(), iface.ip()))
        .collect()
}

fn offered() -> Vec<Value> {
    lan_addresses(&interfaces())
}

fn is_offered(address: &str, offered: &[Value]) -> bool {
    offered.iter().any(|item| item["address"] == address)
}

pub fn validate(input: Config, offered: &[Value]) -> Result<Config, String> {
    if !(1024..=65535).contains(&input.port) {
        return Err("remote_port_invalid".into());
    }
    if !input.enabled {
        return Ok(input);
    }
    if !is_offered(&input.address, offered) {
        return Err("remote_address_invalid".into());
    }
    Ok(input)
}

fn saved() -> Config {
    let value = settings().get_in(STORE, "config").unwrap_or(Value::Null);
    Config {
        enabled: value.get("enabled") == Some(&Value::Bool(true)),
        address: value.get("address").and_then(Value::as_str).unwrap_or_default().to_string(),
        port: value.get("port").and_then(Value::as_i64).unwrap_or(DEFAULT_PORT as i64),
    }
}

struct Listener {
    url: String,
    stop: oneshot::Sender<()>,
}

#[derive(Default)]
struct State {
    listener: Option<Listener>,
    error: Option<String>,
    target: String,
}

fn state() -> &'static Mutex<State> {
    static STATE: std::sync::OnceLock<Mutex<State>> = std::sync::OnceLock::new();
    STATE.get_or_init(Default::default)
}

pub fn set_target(url: &str) {
    state().lock().expect("remote lock").target = url.to_string();
}

pub fn stop() {
    if let Some(listener) = state().lock().expect("remote lock").listener.take() {
        let _ = listener.stop.send(());
    }
}

fn admitted(method: &hyper::Method, uri: &hyper::Uri, headers: &HeaderMap) -> bool {
    let query: Vec<(String, String)> = uri
        .query()
        .map(|query| url::form_urlencoded::parse(query.as_bytes()).into_owned().collect())
        .unwrap_or_default();
    let has = |key: &str| query.iter().any(|(name, _)| name == key);
    if has("auth_token") {
        return false;
    }
    if let Some(authorization) = headers.get(hyper::header::AUTHORIZATION) {
        let text = authorization.to_str().unwrap_or("").trim();
        let mut parts = text.splitn(2, char::is_whitespace);
        let scheme = parts.next().unwrap_or("");
        let token = parts.next().unwrap_or("").trim();
        return scheme.eq_ignore_ascii_case("bearer") && !token.is_empty() && !token.contains(char::is_whitespace);
    }
    if method == hyper::Method::POST && uri.path() == "/remote/pair" {
        return true;
    }
    method == hyper::Method::GET && has("ticket")
}

fn forwardable(headers: &HeaderMap) -> HeaderMap {
    let named: Vec<String> = headers
        .get_all(hyper::header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|name| name.trim().to_ascii_lowercase())
        .filter(|name| !name.is_empty())
        .collect();
    let mut out = HeaderMap::new();
    for (name, value) in headers {
        let key = name.as_str();
        if HOP_BY_HOP.contains(&key) || named.iter().any(|item| item == key) {
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    out
}

fn full(status: StatusCode, body: &'static str, json_body: bool) -> Response<Body> {
    let mut response = Response::new(Full::new(Bytes::from_static(body.as_bytes())).map_err(|never| match never {}).boxed());
    *response.status_mut() = status;
    if json_body {
        response.headers_mut().insert(hyper::header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    }
    response
}

fn cors(response: &mut Response<Body>, origin: &str, requested: Option<&HeaderValue>) {
    let headers = response.headers_mut();
    let set = |headers: &mut HeaderMap, name: &'static str, value: HeaderValue| {
        headers.insert(HeaderName::from_static(name), value);
    };
    if let Ok(value) = HeaderValue::from_str(origin) {
        set(headers, "access-control-allow-origin", value);
    }
    set(headers, "vary", HeaderValue::from_static("origin"));
    set(headers, "access-control-allow-methods", HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS"));
    set(
        headers,
        "access-control-allow-headers",
        requested.cloned().unwrap_or(HeaderValue::from_static("authorization, content-type, x-opencode-directory")),
    );
    set(headers, "access-control-max-age", HeaderValue::from_static("600"));
}

async fn handle(request: Request<Incoming>, client: Client<hyper_util::client::legacy::connect::HttpConnector, Incoming>) -> Response<Body> {
    if request.headers().contains_key(hyper::header::UPGRADE) {
        let mut response = full(StatusCode::FORBIDDEN, "", false);
        response.headers_mut().insert(hyper::header::CONNECTION, HeaderValue::from_static("close"));
        return response;
    }
    let origin = request
        .headers()
        .get(hyper::header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .filter(|origin| PHONE_ORIGINS.contains(origin))
        .map(str::to_string);
    let requested = request.headers().get("access-control-request-headers").cloned();
    let finish = |mut response: Response<Body>| {
        if let Some(origin) = &origin {
            cors(&mut response, origin, requested.as_ref());
        }
        response
    };
    if request.method() == hyper::Method::OPTIONS && request.headers().contains_key("access-control-request-method") {
        let status = if origin.is_some() { StatusCode::NO_CONTENT } else { StatusCode::FORBIDDEN };
        return finish(full(status, "", false));
    }
    if !admitted(request.method(), request.uri(), request.headers()) {
        let mut response = full(StatusCode::UNAUTHORIZED, "{\"error\":\"unauthorized\"}", true);
        response.headers_mut().insert(hyper::header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        return finish(response);
    }
    let target = state().lock().expect("remote lock").target.clone();
    let Ok(destination) = url::Url::parse(&target) else {
        return finish(full(StatusCode::BAD_GATEWAY, "{\"error\":\"server_unavailable\"}", true));
    };
    let (parts, body) = request.into_parts();
    let path = parts.uri.path_and_query().map(|value| value.as_str()).unwrap_or("/");
    let host = format!("{}:{}", destination.host_str().unwrap_or("127.0.0.1"), destination.port_or_known_default().unwrap_or(80));
    let Ok(uri) = format!("http://{host}{path}").parse::<hyper::Uri>() else {
        return finish(full(StatusCode::BAD_REQUEST, "", false));
    };
    let mut headers = forwardable(&parts.headers);
    if origin.is_some() {
        headers.remove(hyper::header::ORIGIN);
    }
    if let Ok(value) = HeaderValue::from_str(&host) {
        headers.insert(hyper::header::HOST, value);
    }
    let mut upstream = Request::builder().method(parts.method).uri(uri).body(body).expect("upstream request");
    *upstream.headers_mut() = headers;
    match client.request(upstream).await {
        Ok(answer) => {
            let (parts, body) = answer.into_parts();
            let mut headers = forwardable(&parts.headers);
            let names: Vec<HeaderName> =
                headers.keys().filter(|name| name.as_str().starts_with("access-control-")).cloned().collect();
            for name in names {
                headers.remove(name);
            }
            let mut response = Response::new(body.boxed());
            *response.status_mut() = parts.status;
            *response.headers_mut() = headers;
            finish(response)
        }
        Err(_) => finish(full(StatusCode::BAD_GATEWAY, "{\"error\":\"server_unavailable\"}", true)),
    }
}

async fn listen(host: &str, port: u16) -> Result<Listener, String> {
    let ip: IpAddr = host.parse().map_err(|_| "remote_address_invalid".to_string())?;
    let listener = tokio::net::TcpListener::bind(SocketAddr::new(ip, port)).await.map_err(|error| match error.kind() {
        std::io::ErrorKind::AddrInUse => "EADDRINUSE".to_string(),
        std::io::ErrorKind::AddrNotAvailable => "EADDRNOTAVAIL".to_string(),
        std::io::ErrorKind::PermissionDenied => "EACCES".to_string(),
        _ => error.to_string(),
    })?;
    let port = listener.local_addr().map(|address| address.port()).unwrap_or(port);
    let (stop, mut stopped) = oneshot::channel::<()>();
    let client: Client<_, Incoming> = Client::builder(TokioExecutor::new()).build_http();
    tokio::spawn(async move {
        let connections = Arc::new(tokio::sync::Notify::new());
        loop {
            tokio::select! {
                _ = &mut stopped => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { continue };
                    let client = client.clone();
                    let closing = connections.clone();
                    tokio::spawn(async move {
                        let service = hyper::service::service_fn(move |request| {
                            let client = client.clone();
                            async move { Ok::<_, std::convert::Infallible>(handle(request, client).await) }
                        });
                        let connection = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service);
                        tokio::select! {
                            _ = connection => {}
                            _ = closing.notified() => {}
                        }
                    });
                }
            }
        }
        connections.notify_waiters();
    });
    let shown = if host.contains(':') { format!("[{host}]") } else { host.to_string() };
    Ok(Listener { url: format!("http://{shown}:{port}"), stop })
}

async fn apply(config: &Config) {
    stop();
    state().lock().expect("remote lock").error = None;
    if !config.enabled {
        return;
    }
    if !is_offered(&config.address, &offered()) {
        state().lock().expect("remote lock").error = Some("remote_address_gone".into());
        return;
    }
    let result = listen(&config.address, config.port as u16).await;
    let mut current = state().lock().expect("remote lock");
    match result {
        Ok(listener) => current.listener = Some(listener),
        Err(error) => current.error = Some(error),
    }
}

pub async fn start() {
    apply(&saved()).await;
}

pub fn status() -> Value {
    let config = saved();
    let current = state().lock().expect("remote lock");
    json!({
        "enabled": config.enabled,
        "address": config.address,
        "port": config.port,
        "addresses": offered(),
        "running": current.listener.is_some(),
        "url": current.listener.as_ref().map(|listener| listener.url.clone()),
        "error": current.error,
    })
}

pub async fn configure(input: &Value) -> Result<Value, String> {
    let change = Config {
        enabled: input.get("enabled") == Some(&Value::Bool(true)),
        address: input.get("address").and_then(Value::as_str).unwrap_or_default().to_string(),
        port: input.get("port").and_then(|port| port.as_f64()).filter(|port| port.fract() == 0.0).map(|port| port as i64).unwrap_or(-1),
    };
    let config = validate(change, &offered())?;
    settings().set_in(STORE, "config", json!({ "enabled": config.enabled, "address": config.address, "port": config.port }));
    apply(&config).await;
    Ok(status())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_ipv4_first_and_drops_link_local_and_loopback() {
        let entries = vec![
            ("en0".to_string(), "fe80::1".parse().unwrap()),
            ("en0".to_string(), "2001:db8::1".parse().unwrap()),
            ("lo".to_string(), "127.0.0.1".parse().unwrap()),
            ("en0".to_string(), "192.168.1.4".parse().unwrap()),
        ];
        let list = lan_addresses(&entries);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["address"], "192.168.1.4");
        assert_eq!(list[1]["address"], "2001:db8::1");
    }

    #[test]
    fn validates_ports_and_offered_addresses() {
        let offered = vec![json!({ "address": "192.168.1.4", "name": "en0" })];
        let base = Config { enabled: true, address: "192.168.1.4".into(), port: 47100 };
        assert!(validate(base.clone(), &offered).is_ok());
        assert_eq!(validate(Config { port: 80, ..base.clone() }, &offered).unwrap_err(), "remote_port_invalid");
        assert_eq!(validate(Config { address: "10.0.0.1".into(), ..base.clone() }, &offered).unwrap_err(), "remote_address_invalid");
        assert!(validate(Config { enabled: false, address: "x".into(), ..base }, &offered).is_ok());
    }

    #[test]
    fn admits_bearer_pairing_and_ticket_requests_only() {
        let headers = HeaderMap::new();
        let get = hyper::Method::GET;
        let post = hyper::Method::POST;
        assert!(admitted(&post, &"/remote/pair".parse().unwrap(), &headers));
        assert!(admitted(&get, &"/event?ticket=x".parse().unwrap(), &headers));
        assert!(!admitted(&get, &"/session".parse().unwrap(), &headers));
        assert!(!admitted(&get, &"/x?ticket=a&auth_token=b".parse().unwrap(), &headers));
        let mut bearer = HeaderMap::new();
        bearer.insert(hyper::header::AUTHORIZATION, HeaderValue::from_static("Bearer abc"));
        assert!(admitted(&get, &"/session".parse().unwrap(), &bearer));
        bearer.insert(hyper::header::AUTHORIZATION, HeaderValue::from_static("Basic abc"));
        assert!(!admitted(&get, &"/session".parse().unwrap(), &bearer));
    }
}
