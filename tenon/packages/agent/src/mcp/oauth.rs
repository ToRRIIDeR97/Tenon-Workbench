use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use regex::Regex;
use reqwest::{Method, Url};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tenon_engine::llm::parse;
use tenon_engine::planner::image::base64_encode;

use super::failure::Failure;
use super::shape::{self, Shape};
use super::store::Store;
use super::web::{Answer, Headers, Web};

const LATEST: &str = "2025-11-25";
pub const CALLBACK_PORT: u16 = 19876;
pub const CALLBACK_PATH: &str = "/mcp/oauth/callback";
const VERIFIER_LENGTH: usize = 43;
const VERIFIER_CHARACTERS: &[u8] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
const SERVER_ERROR: &str = "server_error";
const ERROR_CODES: [&str; 17] = [
    "invalid_request",
    "invalid_client",
    "invalid_grant",
    "unauthorized_client",
    "unsupported_grant_type",
    "invalid_scope",
    "access_denied",
    SERVER_ERROR,
    "temporarily_unavailable",
    "unsupported_response_type",
    "unsupported_token_type",
    "invalid_token",
    "method_not_allowed",
    "too_many_requests",
    "invalid_client_metadata",
    "insufficient_scope",
    "invalid_target",
];

#[derive(Clone, Debug, Default)]
pub struct Challenge {
    pub metadata: Option<Url>,
    pub scope: Option<String>,
    pub error: Option<String>,
}

static CHALLENGE_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(resource_metadata|scope|error)=(?:"([^"]+)"|([^\s,]+))"#)
        .expect("a fixed pattern")
});

impl Challenge {
    pub fn read(header: Option<&str>) -> Self {
        let mut challenge = Self::default();
        let Some(header) = header else {
            return challenge;
        };
        let mut words = header.split(' ');
        let bearer = words
            .next()
            .is_some_and(|word| word.eq_ignore_ascii_case("bearer"));
        if !bearer || words.next().is_none_or(str::is_empty) {
            return challenge;
        }
        let mut metadata = None;
        for found in CHALLENGE_FIELD.captures_iter(header) {
            let value = found.get(2).or(found.get(3));
            let value = value.map(|value| value.as_str().to_owned());
            let field = match &found[1] {
                "scope" => &mut challenge.scope,
                "error" => &mut challenge.error,
                _ => &mut metadata,
            };
            if field.is_none() {
                *field = value;
            }
        }
        challenge.metadata = metadata.and_then(|url| Url::parse(&url).ok());
        challenge
    }
}

#[derive(Clone, Debug, Default)]
pub struct Settings {
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    pub scope: Option<String>,
    pub callback_port: Option<u16>,
    pub redirect_uri: Option<String>,
}

#[derive(Default)]
struct Pending {
    client: Option<Value>,
    tokens: Option<Value>,
}

pub struct Account {
    store: Arc<Store>,
    name: String,
    server: String,
    settings: Settings,
    pending: Option<Mutex<Pending>>,
    asked: Mutex<Option<Url>>,
    challenge: Mutex<Challenge>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Forget {
    All,
    Tokens,
}

pub fn now() -> f64 {
    let elapsed = SystemTime::now().duration_since(UNIX_EPOCH);
    elapsed.map_or(0.0, |elapsed| elapsed.as_millis() as f64 / 1000.0)
}

pub fn random_hex() -> String {
    let bytes: [u8; 32] = rand::random();
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn record(fields: &[(&str, Option<&Value>)]) -> Value {
    let fields = fields.iter();
    let fields = fields.filter_map(|(name, value)| Some(((*name).to_owned(), (*value)?.clone())));
    Value::Object(fields.collect())
}

fn text<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    value.get(name)?.as_str()
}

impl Account {
    pub fn new(store: Arc<Store>, name: &str, server: &str, settings: Settings) -> Self {
        Self {
            store,
            name: name.to_owned(),
            server: server.to_owned(),
            settings,
            pending: None,
            asked: Mutex::default(),
            challenge: Mutex::default(),
        }
    }

    pub fn trying(mut self) -> Self {
        self.pending = Some(Mutex::default());
        self
    }

    fn held(&self) -> Option<MutexGuard<'_, Pending>> {
        let pending = self.pending.as_ref()?;
        Some(pending.lock().unwrap_or_else(PoisonError::into_inner))
    }

    fn redirect_url(&self) -> String {
        let port = self.settings.callback_port.unwrap_or(CALLBACK_PORT);
        let local = || format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
        let given = self.settings.redirect_uri.clone();
        given.filter(|url| !url.is_empty()).unwrap_or_else(local)
    }

    fn description(&self) -> Value {
        let has_secret = self.settings.client_secret.as_deref();
        let has_secret = has_secret.is_some_and(|secret| !secret.is_empty());
        let mut description = json!({
            "redirect_uris": [self.redirect_url()],
            "client_name": "Tenon Workbench",
            "client_uri": "https://opencode.ai",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": if has_secret { "client_secret_post" } else { "none" },
        });
        if let Some(scope) = self.scope() {
            description["scope"] = scope.into();
        }
        description
    }

    fn scope(&self) -> Option<&str> {
        let scope = self.settings.scope.as_deref();
        scope.filter(|scope| !scope.is_empty())
    }

    fn configured(&self, issuer: Option<&Value>) -> Option<Value> {
        let id = self.settings.client_id.as_ref()?;
        let id = Value::from(id.as_str());
        let secret = self.settings.client_secret.as_deref().map(Value::from);
        Some(record(&[
            ("client_id", Some(&id)),
            ("client_secret", secret.as_ref()),
            ("issuer", issuer),
        ]))
    }

    fn client(&self) -> Option<Value> {
        if let Some(pending) = self.held() {
            let Some(id) = &self.settings.client_id else {
                return pending.client.clone();
            };
            let known = pending.client.as_ref();
            let known = known.filter(|known| known["client_id"] == id.as_str());
            if let Some(issuer) = known.and_then(|known| known.get("issuer")) {
                return self.configured(Some(issuer));
            }
        }
        let entry = self.store.get_for(&self.name, &self.server);
        let stored = entry.as_ref().and_then(|entry| entry.get("clientInfo"));
        if let Some(id) = &self.settings.client_id {
            let stored = stored.filter(|stored| stored["clientId"] == id.as_str());
            return self.configured(stored.and_then(|stored| stored.get("issuer")));
        }
        let stored = stored?;
        let expires = stored["clientSecretExpiresAt"].as_f64().unwrap_or(0.0);
        if expires != 0.0 && expires < now() {
            return None;
        }
        Some(record(&[
            ("client_id", stored.get("clientId")),
            ("client_secret", stored.get("clientSecret")),
            ("issuer", stored.get("issuer")),
        ]))
    }

    fn stored_client(&self, client: &Value) -> Option<Value> {
        let issuer = client.get("issuer");
        if let Some(id) = &self.settings.client_id {
            let same = client["client_id"] == id.as_str() && issuer.is_some();
            return same
                .then(|| record(&[("clientId", client.get("client_id")), ("issuer", issuer)]));
        }
        Some(record(&[
            ("clientId", client.get("client_id")),
            ("clientSecret", client.get("client_secret")),
            ("clientIdIssuedAt", client.get("client_id_issued_at")),
            (
                "clientSecretExpiresAt",
                client.get("client_secret_expires_at"),
            ),
            ("issuer", issuer),
        ]))
    }

    fn save_client(&self, client: Value) {
        if let Some(mut pending) = self.held() {
            pending.client = Some(client);
            return;
        }
        if let Some(client) = self.stored_client(&client) {
            let url = Some(self.server.as_str());
            let _ = self.store.put(&self.name, "clientInfo", client, url);
        }
    }

    fn tokens(&self) -> Option<Value> {
        if let Some(pending) = self.held() {
            return pending.tokens.clone();
        }
        let entry = self.store.get_for(&self.name, &self.server)?;
        let stored = entry.get("tokens")?;
        Some(record(&[
            ("access_token", stored.get("accessToken")),
            ("refresh_token", stored.get("refreshToken")),
            ("issuer", stored.get("issuer")),
        ]))
    }

    pub fn token(&self) -> Option<String> {
        text(&self.tokens()?, "access_token").map(str::to_owned)
    }

    fn stored_tokens(tokens: &Value) -> Value {
        let lasts = tokens["expires_in"].as_f64().filter(|lasts| *lasts != 0.0);
        let expires = lasts.map(|lasts| Value::from(now() + lasts));
        record(&[
            ("accessToken", tokens.get("access_token")),
            ("refreshToken", tokens.get("refresh_token")),
            ("expiresAt", expires.as_ref()),
            ("scope", tokens.get("scope")),
            ("issuer", tokens.get("issuer")),
        ])
    }

    fn save_tokens(&self, tokens: Value) {
        if let Some(mut pending) = self.held() {
            pending.tokens = Some(tokens);
            return;
        }
        let tokens = Self::stored_tokens(&tokens);
        let url = Some(self.server.as_str());
        let _ = self.store.put(&self.name, "tokens", tokens, url);
    }

    fn verifier(&self) -> Result<String, Failure> {
        let entry = self.store.get(&self.name);
        let verifier = entry.as_ref().and_then(|entry| text(entry, "codeVerifier"));
        verifier.map(str::to_owned).ok_or_else(|| {
            let name = &self.name;
            Failure::plain(format!("No code verifier saved for MCP server: {name}"))
        })
    }

    fn state(&self) -> String {
        let entry = self.store.get(&self.name);
        let known = entry.as_ref().and_then(|entry| text(entry, "oauthState"));
        if let Some(known) = known.filter(|known| !known.is_empty()) {
            return known.to_owned();
        }
        let state = random_hex();
        let _ = self
            .store
            .put(&self.name, "oauthState", state.as_str().into(), None);
        state
    }

    fn forget(&self, what: Forget) {
        if let Some(mut pending) = self.held() {
            pending.tokens = None;
            if what == Forget::All {
                pending.client = None;
            }
            return;
        }
        let _ = match what {
            Forget::All => self.store.remove(&self.name),
            Forget::Tokens => self.store.clear(&self.name, "tokens"),
        };
    }

    pub fn commit(&self) {
        let Some(pending) = self.held() else {
            return;
        };
        let Some(tokens) = &pending.tokens else {
            return;
        };
        let client = pending.client.as_ref();
        let client = client.and_then(|client| self.stored_client(client));
        let client = client.or_else(|| {
            let id = self.settings.client_id.as_deref()?;
            let entry = self.store.get_for(&self.name, &self.server)?;
            let known = entry.get("clientInfo")?;
            (known["clientId"] == id).then(|| known.clone())
        });
        let tokens = Self::stored_tokens(tokens);
        let url = Value::from(self.server.as_str());
        let entry = record(&[
            ("tokens", Some(&tokens)),
            ("clientInfo", client.as_ref()),
            ("serverUrl", Some(&url)),
        ]);
        let _ = self.store.set(&self.name, entry);
    }

    pub fn remember(&self, challenge: &Challenge) {
        let known = self.challenge.lock();
        *known.unwrap_or_else(PoisonError::into_inner) = challenge.clone();
    }

    pub fn challenge(&self) -> Challenge {
        let known = self.challenge.lock();
        known.unwrap_or_else(PoisonError::into_inner).clone()
    }

    pub fn asked(&self) -> Option<Url> {
        let mut asked = self.asked.lock().unwrap_or_else(PoisonError::into_inner);
        asked.take()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Authorized,
    Redirect,
}

pub struct SignIn<'a> {
    pub web: &'a Web,
    pub headers: &'a Headers,
    pub url: &'a Url,
    pub challenge: &'a Challenge,
    pub code: Option<&'a str>,
}

pub async fn authorize(account: &Account, sign_in: &SignIn<'_>) -> Result<Outcome, Failure> {
    let failure = match attempt(account, sign_in).await {
        Err(failure) => failure,
        done => return done,
    };
    let code = match &failure {
        Failure::OAuth { code, .. } => code.as_str(),
        _ => "",
    };
    match code {
        "invalid_client" | "unauthorized_client" => account.forget(Forget::All),
        "invalid_grant" => account.forget(Forget::Tokens),
        _ => return Err(failure),
    }
    attempt(account, sign_in).await
}

fn same_issuer(left: &str, right: &str) -> bool {
    let (left, right) = match (Url::parse(left), Url::parse(right)) {
        (Ok(left), Ok(right)) => (left.to_string(), right.to_string()),
        _ => (left.to_owned(), right.to_owned()),
    };
    let trimmed = |text: &str, other: &str| text.strip_suffix('/') == Some(other);
    left == right || trimmed(&left, &right) || trimmed(&right, &left)
}

fn from_issuer(value: Option<Value>, issuer: &str) -> Option<Value> {
    value.filter(|value| text(value, "issuer").is_none_or(|known| same_issuer(known, issuer)))
}

fn words<'a>(value: &'a Value, name: &str) -> Option<Vec<&'a str>> {
    let items = value.get(name)?.as_array()?;
    Some(items.iter().filter_map(Value::as_str).collect())
}

fn wanted_scope(
    account: &Account,
    asked: Option<&str>,
    resource: Option<&Value>,
    server: Option<&Value>,
) -> Option<String> {
    let offered = resource.and_then(|resource| words(resource, "scopes_supported"));
    let offered = offered.map(|scopes| scopes.join(" "));
    let some = |scope: Option<&str>| {
        let scope = scope.filter(|scope| !scope.is_empty());
        scope.map(str::to_owned)
    };
    let scope = some(asked)
        .or_else(|| some(offered.as_deref()))
        .or_else(|| some(account.scope()))?;
    let known = server.and_then(|server| words(server, "scopes_supported"));
    let known = known.is_some_and(|scopes| scopes.contains(&"offline_access"));
    if known && !scope.split(' ').any(|word| word == "offline_access") {
        return Some(format!("{scope} offline_access"));
    }
    Some(scope)
}

async fn attempt(account: &Account, sign_in: &SignIn<'_>) -> Result<Outcome, Failure> {
    let resource = find_resource(sign_in).await.ok();
    let issuer = resource
        .as_ref()
        .and_then(|resource| words(resource, "authorization_servers")?.first().copied())
        .map_or_else(|| root_of(sign_in.url), str::to_owned);
    let server = find_server(sign_in, &issuer).await?;
    let audience = resource
        .as_ref()
        .map(|resource| allowed_audience(sign_in.url, resource))
        .transpose()?;
    let scope = wanted_scope(
        account,
        sign_in.challenge.scope.as_deref(),
        resource.as_ref(),
        server.as_ref(),
    );
    let place = Place {
        sign_in,
        issuer: &issuer,
        server: server.as_ref(),
        audience: audience.as_deref(),
    };
    let known = from_issuer(account.client(), &issuer);
    let unbound = known
        .clone()
        .filter(|client| text(client, "issuer").is_none());
    let bind = || {
        if let Some(mut client) = unbound.clone() {
            client["issuer"] = issuer.as_str().into();
            account.save_client(client);
        }
    };
    let client = match known {
        Some(client) => client,
        None if sign_in.code.is_some() => {
            return Err(Failure::plain("Existing OAuth client information is required when exchanging an authorization code"));
        }
        None => {
            let mut client = place.register(account, scope.as_deref()).await?;
            client["issuer"] = issuer.as_str().into();
            account.save_client(client.clone());
            client
        }
    };
    let save = |mut tokens: Value| {
        bind();
        tokens["issuer"] = issuer.as_str().into();
        account.save_tokens(tokens);
        Outcome::Authorized
    };
    if let Some(code) = sign_in.code {
        let verifier = account.verifier()?;
        let redirect = account.redirect_url();
        let fields = [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", &verifier),
            ("redirect_uri", &redirect),
        ];
        return place.exchange(&client, &fields).await.map(save);
    }
    let tokens = from_issuer(account.tokens(), &issuer);
    let refresh = tokens
        .as_ref()
        .and_then(|tokens| text(tokens, "refresh_token"));
    if let Some(refresh) = refresh.filter(|refresh| !refresh.is_empty()) {
        let fields = [("grant_type", "refresh_token"), ("refresh_token", refresh)];
        match place.exchange(&client, &fields).await {
            Ok(mut tokens) => {
                if tokens.get("refresh_token").is_none() {
                    tokens["refresh_token"] = refresh.into();
                }
                return Ok(save(tokens));
            }
            Err(failure @ Failure::OAuth { .. }) if !is_server_error(&failure) => {
                return Err(failure);
            }
            Err(_) => {}
        }
    }
    let state = account.state();
    let (url, verifier) = place.start(account, &client, &state, scope.as_deref())?;
    let _ = account
        .store
        .put(&account.name, "codeVerifier", verifier.into(), None);
    let mut asked = account.asked.lock().unwrap_or_else(PoisonError::into_inner);
    *asked = Some(url);
    Ok(Outcome::Redirect)
}

fn is_server_error(failure: &Failure) -> bool {
    matches!(failure, Failure::OAuth { code, .. } if code == SERVER_ERROR)
}

fn root_of(url: &Url) -> String {
    url.join("/").map_or_else(|_| url.to_string(), String::from)
}

fn allowed_audience(server: &Url, resource: &Value) -> Result<String, Failure> {
    let mut wanted = server.clone();
    wanted.set_fragment(None);
    let found = text(resource, "resource").unwrap_or_default();
    let configured = Url::parse(found).map_err(|error| Failure::plain(error.to_string()))?;
    let folder = |url: &Url| {
        let path = url.path();
        if path.ends_with('/') {
            path.to_owned()
        } else {
            format!("{path}/")
        }
    };
    let allowed = wanted.origin() == configured.origin()
        && wanted.path().len() >= configured.path().len()
        && folder(&wanted).starts_with(&folder(&configured));
    if allowed {
        return Ok(found.to_owned());
    }
    Err(Failure::plain(format!(
        "Protected resource {found} does not match expected {wanted} (or origin)"
    )))
}

async fn look(sign_in: &SignIn<'_>, url: &Url, headers: &[(&str, &str)]) -> Option<Answer> {
    let base = sign_in.headers.clone();
    let mut full = base.clone();
    for (name, value) in headers {
        full.set(name, value);
    }
    match sign_in.web.send(Method::GET, url, &full, None).await {
        Ok(answer) => Some(answer),
        Err(_) => sign_in.web.send(Method::GET, url, &base, None).await.ok(),
    }
}

async fn read(answer: Answer, shape: &Shape) -> Result<Value, Failure> {
    let body = answer.response.text().await.unwrap_or_default();
    let read = parse(&body).and_then(|body| shape.read(&body));
    read.ok_or_else(|| Failure::plain("The sign-in server sent an invalid answer"))
}

async fn find_resource(sign_in: &SignIn<'_>) -> Result<Value, Failure> {
    const NAME: &str = "/.well-known/oauth-protected-resource";
    let missing = || {
        Failure::plain("Resource server does not implement OAuth 2.0 Protected Resource Metadata.")
    };
    let headers = [("mcp-protocol-version", LATEST)];
    let path = sign_in.url.path();
    let place = |path: &str| sign_in.url.join(path).map_err(|_| missing());
    let mut answer = if let Some(url) = &sign_in.challenge.metadata {
        look(sign_in, url, &headers).await
    } else {
        let mut url = place(&format!("{NAME}{}", path.strip_suffix('/').unwrap_or(path)))?;
        url.set_query(sign_in.url.query());
        look(sign_in, &url, &headers).await
    };
    let retry = answer
        .as_ref()
        .is_none_or(|answer| !answer.ok() && answer.status() < 500 && path != "/");
    if sign_in.challenge.metadata.is_none() && retry {
        answer = look(sign_in, &place(NAME)?, &headers).await;
    }
    let answer = answer.filter(Answer::ok).ok_or_else(missing)?;
    read(answer, &shape::PROTECTED_RESOURCE).await
}

async fn find_server(sign_in: &SignIn<'_>, issuer: &str) -> Result<Option<Value>, Failure> {
    const OAUTH: &str = "/.well-known/oauth-authorization-server";
    const OPENID: &str = "/.well-known/openid-configuration";
    let issuer = Url::parse(issuer).map_err(|error| Failure::plain(error.to_string()))?;
    let path = issuer.path();
    let path = path.strip_suffix('/').unwrap_or(path);
    let mut places = vec![
        (format!("{OAUTH}{path}"), true),
        (format!("{OPENID}{path}"), false),
    ];
    if issuer.path() != "/" {
        places.push((format!("{path}{OPENID}"), false));
    }
    let headers = [
        ("mcp-protocol-version", LATEST),
        ("accept", "application/json"),
    ];
    for (place, plain) in places {
        let url = issuer.join(&place);
        let url = url.map_err(|error| Failure::plain(error.to_string()))?;
        let Some(answer) = look(sign_in, &url, &headers).await else {
            continue;
        };
        let status = answer.status();
        if !answer.ok() {
            if status < 500 {
                continue;
            }
            let kind = if plain { "OAuth" } else { "OpenID provider" };
            return Err(Failure::plain(format!(
                "HTTP {status} trying to load {kind} metadata from {url}"
            )));
        }
        let shape = if plain {
            &shape::OAUTH_SERVER
        } else {
            &shape::OPENID_SERVER
        };
        return read(answer, shape).await.map(Some);
    }
    Ok(None)
}

async fn refusal(answer: Answer) -> Failure {
    let status = answer.status();
    let unfollowed = answer.unfollowed();
    let body = answer.response.text().await.unwrap_or_default();
    let found = parse(&body).and_then(|body| shape::SIGN_IN_ERROR.read(&body));
    let (code, message) = match &found {
        Some(found) => {
            let code = text(found, "error").unwrap_or_default();
            let known = ERROR_CODES.iter().find(|known| **known == code);
            let message = text(found, "error_description").filter(|text| !text.is_empty());
            let message = message.unwrap_or(code);
            (*known.unwrap_or(&SERVER_ERROR), message.to_owned())
        }
        None => {
            let detail = unfollowed.unwrap_or_else(|| {
                format!("Invalid OAuth error response: it is not a JSON error. Raw body: {body}")
            });
            (SERVER_ERROR, format!("HTTP {status}: {detail}"))
        }
    };
    Failure::OAuth {
        code: code.to_owned(),
        message,
    }
}

struct Place<'a> {
    sign_in: &'a SignIn<'a>,
    issuer: &'a str,
    server: Option<&'a Value>,
    audience: Option<&'a str>,
}

pub fn set_field(fields: &mut Vec<(String, String)>, name: &str, value: &str) {
    let mut kept = false;
    fields.retain_mut(|(known, current)| {
        if known != name {
            return true;
        }
        value.clone_into(current);
        !std::mem::replace(&mut kept, true)
    });
    if !kept {
        fields.push((name.to_owned(), value.to_owned()));
    }
}

fn encoded(fields: &[(String, String)]) -> String {
    let mut url = Url::parse("form:").expect("a fixed address");
    url.query_pairs_mut().extend_pairs(fields);
    url.query().unwrap_or_default().to_owned()
}

fn sign_in_method<'a>(client: &'a Value, supported: &[&str]) -> &'a str {
    const METHODS: [&str; 3] = ["client_secret_basic", "client_secret_post", "none"];
    let has_secret = client.get("client_secret").is_some();
    let supports = |method: &str| supported.contains(&method);
    if let Some(method) = text(client, "token_endpoint_auth_method") {
        if METHODS.contains(&method) && (supported.is_empty() || supports(method)) {
            return method;
        }
    }
    match has_secret {
        true if supported.is_empty() || supports("client_secret_basic") => "client_secret_basic",
        true if supports("client_secret_post") || !supports("none") => "client_secret_post",
        _ => "none",
    }
}

impl Place<'_> {
    fn endpoint(&self, name: &str, fallback: &str) -> Result<Url, Failure> {
        let given = self.server.and_then(|server| text(server, name));
        let url = match given {
            Some(url) => Url::parse(url),
            None => Url::parse(self.issuer).and_then(|issuer| issuer.join(fallback)),
        };
        url.map_err(|error| Failure::plain(error.to_string()))
    }

    async fn register(&self, account: &Account, scope: Option<&str>) -> Result<Value, Failure> {
        const NAME: &str = "registration_endpoint";
        let given = |server: &Value| text(server, NAME).is_some();
        if self.server.is_some_and(|server| !given(server)) {
            let message = "Incompatible auth server: does not support dynamic client registration";
            return Err(Failure::plain(message));
        }
        let url = self.endpoint(NAME, "/register")?;
        let mut body = account.description();
        if let Some(scope) = scope {
            body["scope"] = scope.into();
        }
        let mut headers = self.sign_in.headers.clone();
        headers.set("content-type", "application/json");
        let body = Some(body.to_string());
        let web = self.sign_in.web;
        let answer = web.send(Method::POST, &url, &headers, body).await?;
        if !answer.ok() {
            return Err(refusal(answer).await);
        }
        read(answer, &shape::REGISTERED).await
    }

    async fn exchange(&self, client: &Value, given: &[(&str, &str)]) -> Result<Value, Failure> {
        let url = self.endpoint("token_endpoint", "/token")?;
        let mut headers = self.sign_in.headers.clone();
        headers.set("content-type", "application/x-www-form-urlencoded");
        headers.set("accept", "application/json");
        let given = given.iter();
        let given = given.map(|(name, value)| ((*name).to_owned(), (*value).to_owned()));
        let mut fields: Vec<_> = given.collect();
        if let Some(audience) = self.audience {
            set_field(&mut fields, "resource", audience);
        }
        let supported = self
            .server
            .and_then(|server| words(server, "token_endpoint_auth_methods_supported"));
        let id = text(client, "client_id").unwrap_or_default();
        let secret = text(client, "client_secret").filter(|secret| !secret.is_empty());
        match (
            sign_in_method(client, &supported.unwrap_or_default()),
            secret,
        ) {
            ("client_secret_basic", Some(secret)) => {
                let login = base64_encode(format!("{id}:{secret}").as_bytes());
                headers.set("authorization", &format!("Basic {login}"));
            }
            ("client_secret_basic", None) => {
                let message = "client_secret_basic authentication requires a client_secret";
                return Err(Failure::plain(message));
            }
            ("client_secret_post", Some(secret)) => {
                set_field(&mut fields, "client_id", id);
                set_field(&mut fields, "client_secret", secret);
            }
            _ => set_field(&mut fields, "client_id", id),
        }
        let web = self.sign_in.web;
        let body = Some(encoded(&fields));
        let answer = web.send(Method::POST, &url, &headers, body).await?;
        if !answer.ok() {
            return Err(refusal(answer).await);
        }
        read(answer, &shape::GRANTED).await
    }

    fn start(
        &self,
        account: &Account,
        client: &Value,
        state: &str,
        scope: Option<&str>,
    ) -> Result<(Url, String), Failure> {
        let mut url = self.endpoint("authorization_endpoint", "/authorize")?;
        let supports = |name: &str, wanted: &str| {
            let words = self.server.and_then(|server| words(server, name));
            words.is_none_or(|words| words.contains(&wanted))
        };
        let start = "Incompatible auth server: does not support";
        if !supports("response_types_supported", "code") {
            return Err(Failure::plain(format!("{start} response type code")));
        }
        if !supports("code_challenge_methods_supported", "S256") {
            return Err(Failure::plain(format!(
                "{start} code challenge method S256"
            )));
        }
        let pick = |_| VERIFIER_CHARACTERS[rand::random_range(0..VERIFIER_CHARACTERS.len())];
        let verifier: String = (0..VERIFIER_LENGTH).map(pick).map(char::from).collect();
        let challenge = base64_encode(&Sha256::digest(&verifier));
        let challenge = challenge.replace('+', "-").replace('/', "_");
        let mut fields: Vec<(String, String)> = url.query_pairs().into_owned().collect();
        let redirect = account.redirect_url();
        let id = text(client, "client_id").unwrap_or_default();
        set_field(&mut fields, "response_type", "code");
        set_field(&mut fields, "client_id", id);
        set_field(
            &mut fields,
            "code_challenge",
            challenge.trim_end_matches('='),
        );
        set_field(&mut fields, "code_challenge_method", "S256");
        set_field(&mut fields, "redirect_uri", &redirect);
        set_field(&mut fields, "state", state);
        if let Some(scope) = scope {
            set_field(&mut fields, "scope", scope);
            if scope.split(' ').any(|word| word == "offline_access") {
                fields.push(("prompt".to_owned(), "consent".to_owned()));
            }
        }
        if let Some(audience) = self.audience {
            set_field(&mut fields, "resource", audience);
        }
        url.query_pairs_mut().clear().extend_pairs(fields);
        Ok((url, verifier))
    }
}
