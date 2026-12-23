use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;

use reqwest::Url;
use serde_json::{json, Map, Value};
use tenon_engine::collate::compare_str;
use tokio::task::JoinSet;

use crate::permission::Ask;
use crate::process;
use crate::tools::paths::resolve;

mod callback;
mod catalog;
mod event_stream;
mod events;
mod failure;
mod local;
mod oauth;
mod probe;
mod schema;
mod session;
mod shape;
mod store;
mod streamable;
mod web;

pub use catalog::{clean, tool_name};
pub use failure::Failure;

use callback::Callbacks;
use catalog::List;
use event_stream::EventStream;
use local::Program;
use oauth::{authorize, Account, Outcome, Settings, SignIn};
use probe::Need;
use session::{Client, Identity, Limits, Listener};
use store::Store;
use streamable::{Remote, Streamable};
use web::{Headers, Web};

const DEFAULT_TIMEOUT_MS: u64 = 30_000;
const TOAST_MS: u64 = 8000;

pub trait Notices: Send + Sync + 'static {
    fn publish(&self, kind: &str, data: Value);
    fn log(&self, level: &str, message: &str, fields: Value);
    fn open(&self, url: &str) -> impl Future<Output = bool> + Send;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Status {
    Connected,
    Disabled,
    Failed(String),
    NeedsAuth,
    NeedsClientRegistration(String),
}

impl Status {
    pub fn to_json(&self) -> Value {
        match self {
            Self::Connected => json!({ "status": "connected" }),
            Self::Disabled => json!({ "status": "disabled" }),
            Self::Failed(error) => json!({ "status": "failed", "error": error }),
            Self::NeedsAuth => json!({ "status": "needs_auth" }),
            Self::NeedsClientRegistration(error) => {
                json!({ "status": "needs_client_registration", "error": error })
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Problem {
    NotFound(String),
    Failed(String),
}

impl fmt::Display for Problem {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::NotFound(name) => write!(out, "MCP server not found: {name}"),
            Self::Failed(message) => out.write_str(message),
        }
    }
}

impl std::error::Error for Problem {}

struct Flow {
    account: Arc<Account>,
    url: Url,
    headers: Headers,
}

pub struct Shared {
    web: Arc<Web>,
    store: Arc<Store>,
    callbacks: Callbacks,
    flows: Mutex<HashMap<String, Flow>>,
    version: String,
}

pub struct Setup {
    pub config: Map<String, Value>,
    pub timeout_ms: Option<u64>,
    pub folder: String,
}

struct Live {
    id: u64,
    client: Arc<Client>,
    tools: Vec<Value>,
    instructions: Option<String>,
}

#[derive(Default)]
struct Entry {
    added: Option<Value>,
    status: Option<Status>,
    live: Option<Live>,
}

struct Inner<N> {
    shared: Arc<Shared>,
    setup: Setup,
    identity: Arc<Identity>,
    notices: N,
    entries: Mutex<Vec<(String, Entry)>>,
    next: AtomicU64,
}

pub struct Servers<N>(Arc<Inner<N>>);

#[derive(Clone)]
pub struct Tool {
    pub key: String,
    pub server: String,
    pub definition: Value,
    pub timeout: Option<Duration>,
    client: Arc<Client>,
}

pub struct SignInStart {
    pub url: String,
    pub state: String,
}

struct Watch<N> {
    inner: Weak<Inner<N>>,
    name: String,
    id: u64,
    timeout: Option<Duration>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn is_configured(config: &Value) -> bool {
    config.get("type").is_some()
}

fn timeout_of(config: &Value) -> Option<Duration> {
    config["timeout"].as_u64().map(Duration::from_millis)
}

fn unusable(name: &str) -> String {
    format!("Invalid MCP URL for \"{name}\"")
}

fn settings_of(url: &Url, config: &Value) -> Settings {
    let text = |name: &str| config["oauth"][name].as_str().map(str::to_owned);
    let (client_id, client_secret) = probe::client_of(url, config);
    let port = config["oauth"]["callbackPort"].as_u64();
    Settings {
        client_id,
        client_secret,
        scope: text("scope"),
        callback_port: port.and_then(|port| u16::try_from(port).ok()),
        redirect_uri: text("redirectUri"),
    }
}

impl Shared {
    pub fn new(sign_ins: PathBuf, version: &str) -> Result<Arc<Self>, Failure> {
        Ok(Arc::new(Self {
            web: Arc::new(Web::new(&format!("tenon/{version}"))?),
            store: Arc::new(Store::new(sign_ins)),
            callbacks: Callbacks::default(),
            flows: Mutex::default(),
            version: version.to_owned(),
        }))
    }

    async fn need(&self, name: &str, config: &Value, url: &Url) -> Need {
        let entry = self
            .store
            .get_for(name, config["url"].as_str().unwrap_or_default());
        let tokens = entry.as_ref().and_then(|entry| entry.get("tokens"));
        if probe::needs_no_probe(config, tokens, oauth::now()) {
            return Need::Nothing;
        }
        let has_client = probe::client_of(url, config).0.is_some();
        probe::probe(&self.web, url, has_client).await
    }

    pub async fn sign_in_header(&self, name: &str, server: &str, config: &Value) -> Option<String> {
        let url = Url::parse(server).ok()?;
        let entry = self.store.get_for(name, server)?;
        let tokens = entry.get("tokens")?;
        if !probe::is_expiring(tokens, oauth::now()) {
            return Some(format!("Bearer {}", tokens["accessToken"].as_str()?));
        }
        tokens["refreshToken"]
            .as_str()
            .filter(|it| !it.is_empty())?;
        let settings = Settings {
            callback_port: None,
            redirect_uri: None,
            ..settings_of(&url, config)
        };
        let account = Account::new(self.store.clone(), name, server, settings);
        let sign_in = SignIn {
            web: &self.web,
            headers: &Headers::default(),
            url: &url,
            challenge: &oauth::Challenge::default(),
            code: None,
        };
        let done = authorize(&account, &sign_in).await;
        let token = account
            .token()
            .filter(|_| done == Ok(Outcome::Authorized))?;
        Some(format!("Bearer {token}"))
    }
}

impl Tool {
    pub fn permission(&self) -> Ask {
        let mut literal = String::new();
        for letter in self.server.chars() {
            match letter {
                '*' | '?' => literal.extend(['[', letter, ']']),
                _ => literal.push(letter),
            }
        }
        Ask {
            permission: "mcp".into(),
            patterns: vec![self.server.clone()],
            always: vec![literal],
            metadata: json!({ "server": self.server, "tool": self.definition["name"] }),
        }
    }

    pub fn description(&self) -> &str {
        self.definition["description"].as_str().unwrap_or_default()
    }

    pub fn input_schema(&self) -> Value {
        catalog::input_schema(&self.definition)
    }

    pub async fn call(&self, arguments: &Value) -> Result<Value, Failure> {
        let name = self.definition["name"].as_str().unwrap_or_default();
        let arguments = match arguments {
            Value::Object(_) | Value::Array(_) => arguments.clone(),
            _ => json!({}),
        };
        let mut result = self.client.call(name, arguments, self.timeout).await?;
        let content = result["content"].as_array().into_iter().flatten();
        if result["isError"] == true {
            let texts = content.filter(|item| item["type"] == "text");
            let texts = texts.filter_map(|item| item["text"].as_str());
            let texts: Vec<&str> = texts.filter(|text| !text.trim().is_empty()).collect();
            return Err(Failure::plain(if texts.is_empty() {
                "MCP tool returned an error".to_owned()
            } else {
                texts.join("\n\n")
            }));
        }
        let empty = content.count() == 0;
        if let Some(found) = result.get("structuredContent").filter(|_| empty) {
            let text = found.to_string();
            result["content"] = json!([{ "type": "text", "text": text }]);
        }
        Ok(result)
    }
}

impl<N: Notices> Listener for Watch<N> {
    fn logged(&self, params: Value) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let level = match params["level"].as_str().unwrap_or_default() {
            "debug" => "debug",
            "info" | "notice" => "info",
            "warning" => "warn",
            _ => "error",
        };
        let mut fields = json!({ "server": self.name });
        for name in ["logger", "level", "data"] {
            if let Some(value) = params.get(name) {
                fields[name] = value.clone();
            }
        }
        inner.notices.log(level, "MCP server log", fields);
    }

    fn tools_changed(&self) {
        let (inner, name) = (self.inner.clone(), self.name.clone());
        let (id, timeout) = (self.id, self.timeout);
        tokio::spawn(async move {
            let client = inner.upgrade().and_then(|inner| inner.client(&name, id));
            let Some(client) = client else {
                return;
            };
            let Some(tools) = catalog::tools(&client, timeout).await else {
                return;
            };
            let Some(inner) = inner.upgrade() else {
                return;
            };
            let kept = inner.with(&name, |entry| match &mut entry.live {
                Some(live) if live.id == id => {
                    live.tools = tools;
                    true
                }
                _ => false,
            });
            if kept {
                inner.tell_tools_changed(&name);
            }
        });
    }

    fn closed(&self) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let lost = inner.with(&self.name, |entry| {
            let live = entry.live.take_if(|live| live.id == self.id)?;
            entry.status = Some(Status::Failed("Connection closed".to_owned()));
            Some(live)
        });
        if lost.is_some() {
            let fields = json!({ "server": self.name });
            inner.notices.log("warn", "MCP connection closed", fields);
            inner.tell_tools_changed(&self.name);
        }
    }
}

impl<N: Notices> Inner<N> {
    fn with<T>(&self, name: &str, change: impl FnOnce(&mut Entry) -> T) -> T {
        let mut entries = lock(&self.entries);
        let at = entries.iter().position(|(known, _)| known == name);
        let at = at.unwrap_or_else(|| {
            entries.push((name.to_owned(), Entry::default()));
            entries.len() - 1
        });
        change(&mut entries[at].1)
    }

    fn client(&self, name: &str, id: u64) -> Option<Arc<Client>> {
        self.with(name, |entry| {
            let live = entry.live.as_ref().filter(|live| live.id == id)?;
            Some(live.client.clone())
        })
    }

    fn tell_tools_changed(&self, name: &str) {
        let data = json!({ "server": name });
        self.notices.publish("mcp.tools.changed", data);
    }

    fn toast(&self, message: String) {
        let data = json!({
            "title": "MCP Authentication Required",
            "message": message,
            "variant": "warning",
            "duration": TOAST_MS,
        });
        self.notices.publish("tui.toast.show", data);
    }

    fn remote(&self, url: &Url, config: &Value, account: Option<&Arc<Account>>) -> Remote {
        Remote {
            web: self.shared.web.clone(),
            url: url.clone(),
            headers: Headers::of(&config["headers"]),
            account: account.cloned(),
        }
    }

    async fn within(
        config: &Value,
        opening: impl Future<Output = Result<Client, Failure>>,
    ) -> Result<Client, Failure> {
        let patience = config["timeout"].as_u64().unwrap_or(DEFAULT_TIMEOUT_MS);
        let opened = tokio::time::timeout(Duration::from_millis(patience), opening).await;
        opened.unwrap_or_else(|_| {
            let message = format!("Operation timed out after {patience}ms");
            Err(Failure::plain(message))
        })
    }

    async fn open_local(&self, config: &Value) -> Result<Client, Status> {
        let words = config["command"].as_array().into_iter().flatten();
        let mut words = words.filter_map(Value::as_str).map(str::to_owned);
        let name = words.next().unwrap_or_default();
        let args: Vec<String> = words.collect();
        let folder = match config["cwd"].as_str().filter(|cwd| !cwd.is_empty()) {
            Some(cwd) => resolve(&self.setup.folder, cwd),
            None => self.setup.folder.clone(),
        };
        let mut env = Vec::new();
        if name == "opencode" {
            env.push(("BUN_BE_BUN".to_owned(), "1".to_owned()));
        }
        let given = config["environment"].as_object().into_iter().flatten();
        let given = given.filter_map(|(name, value)| Some((name.clone(), value.as_str()?.into())));
        env.extend(given);
        let Some(found) = program_of(&name, &env) else {
            let message = format!("Command not found on PATH: {name}");
            return Err(Status::Failed(message));
        };
        let program = Program {
            name: &found,
            args: &args,
            folder: &folder,
            env: &env,
        };
        let opening = Client::local(&program, self.identity.clone());
        let opened = Self::within(config, opening).await;
        opened.map_err(|failure| Status::Failed(failure.to_string()))
    }

    async fn open_remote(&self, name: &str, config: &Value) -> Result<Client, Status> {
        let address = config["url"].as_str().unwrap_or_default();
        let url = Url::parse(address).map_err(|_| Status::Failed(unusable(name)))?;
        let account = (config["oauth"] != false).then(|| {
            let settings = settings_of(&url, config);
            let store = self.shared.store.clone();
            Arc::new(Account::new(store, name, address, settings))
        });
        let mut last = "Unknown error".to_owned();
        for older in [false, true] {
            let remote = self.remote(&url, config, account.as_ref());
            let identity = self.identity.clone();
            let opened = if older {
                let opening = Client::event_stream(EventStream::new(remote), identity);
                Self::within(config, opening).await
            } else {
                let opening = Client::streamable(Streamable::new(remote), identity);
                Self::within(config, opening).await
            };
            let failure = match opened {
                Ok(client) => {
                    let registration = "This server's sign-in needs an OAuth client ID and secret from its provider.";
                    let status = match self.shared.need(name, config, &url).await {
                        Need::Nothing => return Ok(client),
                        Need::SignIn => Status::NeedsAuth,
                        Need::Registration => {
                            Status::NeedsClientRegistration(registration.to_owned())
                        }
                    };
                    client.close().await;
                    return Err(status);
                }
                Err(failure) => failure,
            };
            last = failure.to_string();
            let refused = matches!(failure, Failure::Unauthorized(_));
            if !refused && (account.is_none() || !last.contains("OAuth")) {
                continue;
            }
            if last.contains("registration") || last.contains("client_id") {
                self.toast(format!("Server \"{name}\" requires a pre-registered client ID. Add clientId to your config."));
                let message = "Server does not support dynamic client registration. Please provide clientId in config.";
                return Err(Status::NeedsClientRegistration(message.to_owned()));
            }
            if let Some(account) = &account {
                self.remember(name, account, &url, config);
            }
            self.toast(format!(
                "Server \"{name}\" requires authentication. Run: tenon mcp auth {name}"
            ));
            return Err(Status::NeedsAuth);
        }
        Err(Status::Failed(last))
    }

    fn remember(&self, name: &str, account: &Arc<Account>, url: &Url, config: &Value) {
        let flow = Flow {
            account: account.clone(),
            url: url.clone(),
            headers: Headers::of(&config["headers"]),
        };
        lock(&self.shared.flows).insert(name.to_owned(), flow);
    }

    async fn learn(&self, client: Client, config: &Value) -> Result<Live, Status> {
        let Some(tools) = catalog::tools(&client, timeout_of(config)).await else {
            client.close().await;
            return Err(Status::Failed("Failed to get tools".to_owned()));
        };
        let instructions = client.instructions();
        let instructions = instructions.map(|text| text.trim().to_owned());
        Ok(Live {
            id: self.next.fetch_add(1, Ordering::Relaxed),
            client: Arc::new(client),
            tools,
            instructions: instructions.filter(|text| !text.is_empty()),
        })
    }

    async fn open(&self, name: &str, config: &Value) -> Result<Live, Status> {
        if config["enabled"] == false {
            return Err(Status::Disabled);
        }
        let opened = if config["type"] == "remote" {
            self.open_remote(name, config).await
        } else {
            self.open_local(config).await
        };
        match opened {
            Ok(client) => self.learn(client, config).await,
            Err(status) => {
                let kind = &status.to_json()["status"];
                let fields = json!({ "key": name, "type": config["type"], "status": kind });
                self.notices.log("warn", "server unavailable", fields);
                Err(status)
            }
        }
    }

    async fn connect(self: &Arc<Self>, name: &str, config: &Value) -> Status {
        match self.open(name, config).await {
            Ok(live) => self.keep(name, live, config).await,
            Err(status) => {
                let old = self.with(name, |entry| {
                    entry.status = Some(status.clone());
                    entry.live.take()
                });
                if let Some(old) = old {
                    old.client.close().await;
                }
                status
            }
        }
    }

    async fn keep(self: &Arc<Self>, name: &str, live: Live, config: &Value) -> Status {
        let client = live.client.clone();
        let watch = Watch {
            inner: Arc::downgrade(self),
            name: name.to_owned(),
            id: live.id,
            timeout: timeout_of(config),
        };
        let old = self.with(name, |entry| {
            entry.status = Some(Status::Connected);
            entry.live.replace(live)
        });
        client.listen(watch);
        if let Some(old) = old {
            old.client.close().await;
        }
        let status = self.with(name, |entry| entry.status.clone());
        status.unwrap_or(Status::Disabled)
    }

    fn config(&self, name: &str) -> Result<Value, Problem> {
        let added = self.known(name, |entry| entry.added.clone()).flatten();
        let configured = self.setup.config.get(name);
        let configured = configured.filter(|config| is_configured(config));
        let found = added.or_else(|| configured.cloned());
        found.ok_or_else(|| Problem::NotFound(name.to_owned()))
    }

    fn known<T>(&self, name: &str, read: impl FnOnce(&Entry) -> T) -> Option<T> {
        let entries = lock(&self.entries);
        let (_, entry) = entries.iter().find(|(known, _)| known == name)?;
        Some(read(entry))
    }

    fn timeout(&self, name: &str, added: Option<&Value>) -> Option<Duration> {
        let configured = self.setup.config.get(name);
        let own = added.and_then(timeout_of);
        let own = own.or_else(|| configured.and_then(timeout_of));
        own.or(self.setup.timeout_ms.map(Duration::from_millis))
    }

    fn connected(&self) -> Vec<(String, Arc<Client>, Option<Duration>)> {
        let entries = lock(&self.entries);
        let live = entries.iter().filter_map(|(name, entry)| {
            let live = entry.live.as_ref()?;
            let timeout = self.timeout(name, entry.added.as_ref());
            Some((name.clone(), live.client.clone(), timeout))
        });
        live.collect()
    }
}

fn program_of(name: &str, env: &[(String, String)]) -> Option<String> {
    let bare = !name.contains(['/', '\\']) && name.as_bytes().get(1) != Some(&b':');
    if !cfg!(windows) || !bare {
        return Some(name.to_owned());
    }
    let mut given = env.iter();
    let path = given.find(|(name, _)| name.eq_ignore_ascii_case("path"));
    let path = path.map(|(_, path)| path.into());
    let path = path
        .or_else(|| std::env::var_os("PATH"))
        .unwrap_or_default();
    process::which_on(name, &path, None)
}

impl<N: Notices> Servers<N> {
    pub async fn start(shared: Arc<Shared>, setup: Setup, notices: N) -> Self {
        let identity = Identity {
            version: shared.version.clone(),
            folder: setup.folder.clone(),
        };
        let names = setup.config.keys();
        let entries = names.map(|name| (name.clone(), Entry::default())).collect();
        let inner = Arc::new(Inner {
            shared,
            setup,
            identity: Arc::new(identity),
            notices,
            entries: Mutex::new(entries),
            next: AtomicU64::new(0),
        });
        let mut opening = JoinSet::new();
        for (name, config) in &inner.setup.config {
            if !is_configured(config) {
                let message = "Ignoring MCP config entry without type";
                inner.notices.log("error", message, json!({ "key": name }));
                continue;
            }
            let (inner, name, config) = (inner.clone(), name.clone(), config.clone());
            opening.spawn(async move {
                inner.connect(&name, &config).await;
            });
        }
        opening.join_all().await;
        Self(inner)
    }

    pub async fn stop(&self) {
        let entries = std::mem::take(&mut *lock(&self.0.entries));
        let mut closing = JoinSet::new();
        for live in entries.into_iter().filter_map(|(_, entry)| entry.live) {
            closing.spawn(async move {
                if let Some(id) = live.client.process_id() {
                    process::end_descendants(id).await;
                }
                live.client.close().await;
            });
        }
        closing.join_all().await;
        lock(&self.0.shared.flows).clear();
    }

    pub fn status(&self) -> Map<String, Value> {
        let configured = self.0.setup.config.iter();
        let configured = configured.filter(|(_, config)| is_configured(config));
        let mut names: Vec<String> = configured.map(|(name, _)| name.clone()).collect();
        let entries = lock(&self.0.entries);
        let added = entries.iter().filter(|(_, entry)| entry.added.is_some());
        names.extend(added.map(|(name, _)| name.clone()));
        let status = |name: &String| {
            let (_, entry) = entries.iter().find(|(known, _)| known == name)?;
            entry.status.as_ref().map(Status::to_json)
        };
        let disabled = || Status::Disabled.to_json();
        names
            .into_iter()
            .map(|name| {
                let status = status(&name).unwrap_or_else(disabled);
                (name, status)
            })
            .collect()
    }

    pub fn names(&self) -> Vec<String> {
        let live = self.0.connected().into_iter();
        live.map(|(name, ..)| name).collect()
    }

    pub fn instructions(&self) -> Vec<Value> {
        let entries = lock(&self.0.entries);
        let mut found: Vec<(&String, Value)> = entries
            .iter()
            .filter_map(|(name, entry)| {
                let live = entry.live.as_ref()?;
                let text = live.instructions.as_ref()?;
                let tools = live.tools.iter();
                let tools = tools.filter_map(|tool| tool["name"].as_str());
                let tools: Vec<_> = tools.map(|tool| tool_name(name, tool)).collect();
                let item = json!({ "name": name, "instructions": text, "tools": tools });
                Some((name, item))
            })
            .collect();
        found.sort_by(|(left, _), (right, _)| compare_str(left, right));
        found.into_iter().map(|(_, item)| item).collect()
    }

    pub fn tools(&self) -> Vec<Tool> {
        let mut found: Vec<Tool> = Vec::new();
        let entries = lock(&self.0.entries);
        for (server, entry) in entries.iter() {
            let Some(live) = &entry.live else {
                continue;
            };
            let timeout = self.0.timeout(server, entry.added.as_ref());
            for definition in &live.tools {
                let name = definition["name"].as_str().unwrap_or_default();
                let tool = Tool {
                    key: tool_name(server, name),
                    server: server.clone(),
                    definition: definition.clone(),
                    client: live.client.clone(),
                    timeout,
                };
                match found.iter_mut().find(|known| known.key == tool.key) {
                    Some(known) => *known = tool,
                    None => found.push(tool),
                }
            }
        }
        found
    }

    async fn collect(&self, list: List, server: Option<&str>) -> Map<String, Value> {
        let mut asking = JoinSet::new();
        for (at, (name, client, timeout)) in self.0.connected().into_iter().enumerate() {
            if server.is_some_and(|server| server != name) {
                continue;
            }
            asking.spawn(async move { (at, catalog::all(&client, list, timeout).await, name) });
        }
        let mut found = asking.join_all().await;
        found.sort_by_key(|(at, ..)| *at);
        let mut items = Map::new();
        for (_, listed, name) in found {
            match listed {
                Ok(listed) => items.extend(catalog::keyed(&name, list, listed)),
                Err(failure) => {
                    let label = match list {
                        List::Tools => "tools",
                        List::Prompts => "prompts",
                        List::Resources => "resources",
                        List::Templates => "resource templates",
                    };
                    let fields = json!({ "clientName": name, "error": failure.to_string() });
                    let message = format!("failed to get {label}");
                    self.0.notices.log("warn", &message, fields);
                }
            }
        }
        items
    }

    pub async fn prompts(&self) -> Map<String, Value> {
        self.collect(List::Prompts, None).await
    }

    pub async fn resources(&self, server: Option<&str>) -> Map<String, Value> {
        self.collect(List::Resources, server).await
    }

    pub async fn resource_templates(&self, server: Option<&str>) -> Map<String, Value> {
        self.collect(List::Templates, server).await
    }

    async fn ask(
        &self,
        server: &str,
        label: &str,
        method: &str,
        params: Value,
        shape: &shape::Shape,
    ) -> Option<Value> {
        let live = self.0.connected().into_iter();
        let mut live = live.filter(|(name, ..)| name == server);
        let Some((_, client, timeout)) = live.next() else {
            let message = format!("client not found for {label}");
            let fields = json!({ "clientName": server });
            self.0.notices.log("warn", &message, fields);
            return None;
        };
        let limits = Limits {
            timeout,
            follows_progress: false,
        };
        match client.request(method, Some(params), shape, limits).await {
            Ok(result) => Some(result),
            Err(failure) => {
                let fields = json!({ "clientName": server, "error": failure.to_string() });
                let message = format!("failed to {label}");
                self.0.notices.log("error", &message, fields);
                None
            }
        }
    }

    pub async fn prompt(&self, server: &str, name: &str, args: Option<Value>) -> Option<Value> {
        let mut params = json!({ "name": name });
        if let Some(args) = args {
            params["arguments"] = args;
        }
        let shape = &shape::PROMPT;
        self.ask(server, "getPrompt", "prompts/get", params, shape)
            .await
    }

    pub async fn read_resource(&self, server: &str, uri: &str) -> Option<Value> {
        let params = json!({ "uri": uri });
        let shape = &shape::READ_RESOURCE;
        self.ask(server, "readResource", "resources/read", params, shape)
            .await
    }

    pub async fn add(&self, name: &str, config: Value) -> Map<String, Value> {
        self.0
            .with(name, |entry| entry.added = Some(config.clone()));
        self.0.connect(name, &config).await;
        let entries = lock(&self.0.entries);
        let known = entries.iter().filter_map(|(name, entry)| {
            let status = entry.status.as_ref()?;
            Some((name.clone(), status.to_json()))
        });
        known.collect()
    }

    pub async fn connect(&self, name: &str) -> Result<(), Problem> {
        let mut config = self.0.config(name)?;
        config["enabled"] = true.into();
        self.0.connect(name, &config).await;
        Ok(())
    }

    pub async fn disconnect(&self, name: &str) -> Result<(), Problem> {
        self.0.config(name)?;
        let live = self.0.with(name, |entry| {
            entry.status = Some(Status::Disabled);
            entry.live.take()
        });
        if let Some(live) = live {
            live.client.close().await;
        }
        Ok(())
    }

    async fn begin(&self, name: &str) -> Result<(SignInStart, Option<Client>), Problem> {
        let config = self.0.config(name)?;
        let failed = |message: String| Err(Problem::Failed(message));
        if config["type"] != "remote" {
            return failed(format!("MCP server {name} is not a remote server"));
        }
        if config["oauth"] == false {
            return failed(format!("MCP server {name} has OAuth explicitly disabled"));
        }
        let address = config["url"].as_str().unwrap_or_default();
        let Ok(url) = Url::parse(address) else {
            return failed(unusable(name));
        };
        let mut settings = settings_of(&url, &config);
        let port = settings.callback_port.take();
        let local = port.map(|port| format!("http://127.0.0.1:{port}{}", oauth::CALLBACK_PATH));
        settings.redirect_uri = settings.redirect_uri.or(local);
        let shared = &self.0.shared;
        let redirect = settings.redirect_uri.clone();
        let running = shared.callbacks.ensure_running(redirect.as_deref()).await;
        running.map_err(Problem::Failed)?;
        let state = oauth::random_hex();
        let stored = shared
            .store
            .put(name, "oauthState", state.as_str().into(), None);
        stored.map_err(|error| Problem::Failed(error.to_string()))?;
        let account = Account::new(shared.store.clone(), name, address, settings).trying();
        let account = Arc::new(account);
        let asked = |state: String| {
            let url = probe::with_offline_access(account.asked()?);
            self.0.remember(name, &account, &url_of(&config)?, &config);
            let url = url.to_string();
            Some((SignInStart { url, state }, None))
        };
        if shared.need(name, &config, &url).await == Need::SignIn {
            let sign_in = SignIn {
                web: &shared.web,
                headers: &Headers::default(),
                url: &url,
                challenge: &oauth::Challenge::default(),
                code: None,
            };
            let done = authorize(&account, &sign_in).await;
            let done = done.map_err(|failure| Problem::Failed(failure.to_string()))?;
            if done == Outcome::Redirect {
                if let Some(start) = asked(state.clone()) {
                    return Ok(start);
                }
            }
        }
        let remote = self.0.remote(&url, &config, Some(&account));
        let identity = self.0.identity.clone();
        match Client::streamable(Streamable::new(remote), identity).await {
            Ok(client) => {
                account.commit();
                let url = String::new();
                Ok((SignInStart { url, state }, Some(client)))
            }
            Err(failure) => {
                let start = asked(state).filter(|_| matches!(failure, Failure::Unauthorized(_)));
                start.ok_or_else(|| Problem::Failed(failure.to_string()))
            }
        }
    }

    pub async fn start_sign_in(&self, name: &str) -> Result<SignInStart, Problem> {
        let (start, client) = self.begin(name).await?;
        if let Some(client) = client {
            client.close().await;
        }
        Ok(start)
    }

    pub async fn sign_in(&self, name: &str) -> Result<Status, Problem> {
        let (start, client) = self.begin(name).await?;
        let store = &self.0.shared.store;
        let forget = |field: &str| {
            let cleared = store.clear(name, field);
            cleared.map_err(|error| Problem::Failed(error.to_string()))
        };
        if let Some(client) = client {
            let config = self.0.config(name)?;
            let live = match self.0.learn(client, &config).await {
                Ok(live) => live,
                Err(status) => return Ok(status),
            };
            forget("oauthState")?;
            return Ok(self.0.keep(name, live, &config).await);
        }
        let callbacks = &self.0.shared.callbacks;
        let answered = callbacks.expect(&start.state, name);
        if !self.0.notices.open(&start.url).await {
            let data = json!({ "mcpName": name, "url": start.url });
            self.0.notices.publish("mcp.browser.open.failed", data);
        }
        let code = callbacks.code(&start.state, answered).await;
        let code = code.map_err(Problem::Failed)?;
        let entry = store.get(name).unwrap_or_default();
        forget("oauthState")?;
        if entry["oauthState"] != start.state.as_str() {
            let message = "OAuth state mismatch - potential CSRF attack";
            return Err(Problem::Failed(message.to_owned()));
        }
        self.finish_sign_in(name, &code).await
    }

    pub async fn finish_sign_in(&self, name: &str, code: &str) -> Result<Status, Problem> {
        let mut config = self.0.config(name)?;
        let shared = &self.0.shared;
        let flow = lock(&shared.flows).get(name).map(|flow| Flow {
            account: flow.account.clone(),
            url: flow.url.clone(),
            headers: flow.headers.clone(),
        });
        let missing = || Problem::Failed(format!("No pending OAuth flow for MCP server: {name}"));
        let flow = flow.ok_or_else(missing)?;
        let challenge = flow.account.challenge();
        let sign_in = SignIn {
            web: &shared.web,
            headers: &flow.headers,
            url: &flow.url,
            challenge: &challenge,
            code: Some(code),
        };
        if let Err(failure) = authorize(&flow.account, &sign_in).await {
            let message = format!("OAuth completion failed: {failure}");
            return Ok(Status::Failed(message));
        }
        flow.account.commit();
        let cleared = shared.store.clear(name, "codeVerifier");
        cleared.map_err(|error| Problem::Failed(error.to_string()))?;
        lock(&shared.flows).remove(name);
        config["enabled"] = true.into();
        Ok(self.0.connect(name, &config).await)
    }

    pub fn forget_sign_in(&self, name: &str) -> std::io::Result<()> {
        let shared = &self.0.shared;
        shared.store.remove(name)?;
        shared.callbacks.cancel(name);
        lock(&shared.flows).remove(name);
        Ok(())
    }

    pub fn can_sign_in(&self, name: &str) -> Result<bool, Problem> {
        let config = self.0.config(name)?;
        Ok(config["type"] == "remote" && config["oauth"] != false)
    }

    pub fn is_signed_in(&self, name: &str) -> bool {
        let entry = self.0.shared.store.get(name);
        entry.is_some_and(|entry| entry.get("tokens").is_some())
    }

    pub fn sign_in_status(&self, name: &str) -> &'static str {
        const NONE: &str = "not_authenticated";
        let config = self.0.config(name).unwrap_or_default();
        if config["type"] != "remote" {
            return NONE;
        }
        let address = config["url"].as_str().unwrap_or_default();
        let entry = self.0.shared.store.get_for(name, address);
        let Some(tokens) = entry.as_ref().and_then(|entry| entry.get("tokens")) else {
            return NONE;
        };
        let expires = tokens["expiresAt"].as_f64().unwrap_or(0.0);
        if expires != 0.0 && expires < oauth::now() {
            return "expired";
        }
        "authenticated"
    }
}

fn url_of(config: &Value) -> Option<Url> {
    Url::parse(config["url"].as_str()?).ok()
}
