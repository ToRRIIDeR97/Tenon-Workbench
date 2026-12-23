use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::{sleep_until, Instant};

use super::event_stream::EventStream;
use super::failure::Failure;
use super::local::{Local, Program};
use super::schema::Schema;
use super::shape::{self, Shape};
use super::streamable::{Rejection, Streamable};
use crate::lsp::url_of;

const LATEST: &str = "2025-11-25";
const SUPPORTED: [&str; 5] = [
    LATEST,
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);
const ABORTED: &str = "AbortError: The operation was aborted.";

pub trait Listener: Send + Sync {
    fn logged(&self, params: Value);
    fn tools_changed(&self);
    fn closed(&self);
}

pub enum Link {
    Local(Local),
    Streamable(Streamable),
    EventStream(EventStream),
}

enum News {
    Answer(Result<Value, Failure>),
    Progress,
}

type Waiting = HashMap<u64, mpsc::UnboundedSender<News>>;
enum Claim {
    Mine(watch::Sender<Option<Result<(), Failure>>>),
    Theirs(Recovery),
    Done,
}

type Recovery = watch::Receiver<Option<Result<(), Failure>>>;

#[derive(Default)]
struct Server {
    abilities: Map<String, Value>,
    instructions: Option<String>,
}

#[derive(Default)]
struct Tools {
    outputs: HashMap<String, Schema>,
    need_tasks: HashSet<String>,
}

pub struct Identity {
    pub version: String,
    pub folder: String,
}

pub struct Session {
    link: Link,
    identity: Arc<Identity>,
    next: AtomicU64,
    waiting: Mutex<Option<Waiting>>,
    tasks: Mutex<JoinSet<()>>,
    server: Mutex<Server>,
    tools: Mutex<Tools>,
    listener: OnceLock<Box<dyn Listener>>,
    recovery: Mutex<Option<Recovery>>,
}

pub struct Client(Arc<Session>);

#[derive(Clone, Copy, Debug, Default)]
pub struct Limits {
    pub timeout: Option<Duration>,
    pub follows_progress: bool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn number_of(id: &Value) -> Option<u64> {
    match id {
        Value::String(text) => text.trim().parse().ok(),
        _ => id.as_u64(),
    }
}

enum Message<'a> {
    Request(&'a Value, &'a str),
    Notice(&'a str, &'a Value),
    Result(u64, &'a Value),
    Refusal(Option<u64>, i64, &'a str),
}

fn read(message: &Value) -> Option<Message<'_>> {
    let fields = message.as_object()?;
    if fields.get("jsonrpc")?.as_str() != Some("2.0") {
        return None;
    }
    let only = |allowed: &[&str]| fields.keys().all(|name| allowed.contains(&name.as_str()));
    let id = fields.get("id");
    if id.is_some_and(|id| shape::ID.read(id).is_none()) {
        return None;
    }
    if let Some(method) = fields.get("method") {
        let params = fields.get("params").unwrap_or(&Value::Null);
        let known = !fields.contains_key("params") || shape::PARAMS.read(params).is_some();
        if !known || !only(&["jsonrpc", "id", "method", "params"]) {
            return None;
        }
        let method = method.as_str()?;
        return Some(match id {
            Some(id) => Message::Request(id, method),
            None => Message::Notice(method, params),
        });
    }
    if let Some(result) = fields.get("result") {
        shape::ANSWER.read(result)?;
        return only(&["jsonrpc", "id", "result"])
            .then_some(Message::Result(number_of(id?).unwrap_or(u64::MAX), result));
    }
    let error = fields.get("error")?;
    shape::REFUSAL.read(error)?;
    let code = error["code"].as_f64()? as i64;
    only(&["jsonrpc", "id", "error"]).then_some(Message::Refusal(
        id.and_then(number_of),
        code,
        error["message"].as_str()?,
    ))
}

pub fn is_message(message: &Value) -> bool {
    read(message).is_some()
}

pub fn is_reply(message: &Value) -> bool {
    matches!(
        read(message),
        Some(Message::Result(..) | Message::Refusal(..))
    )
}

fn method_of(message: &Value) -> &str {
    message["method"].as_str().unwrap_or_default()
}

fn is_opening(message: &Value) -> bool {
    matches!(
        method_of(message),
        "initialize" | "notifications/initialized"
    )
}

struct Asked<'a> {
    session: &'a Arc<Session>,
    id: u64,
    settled: bool,
}

impl Asked<'_> {
    fn cancel(&mut self, reason: &str) {
        self.settled = true;
        self.session.forget(self.id);
        let params = json!({ "requestId": self.id, "reason": reason });
        let notice =
            json!({ "method": "notifications/cancelled", "params": params, "jsonrpc": "2.0" });
        self.session.post(notice);
    }
}

impl Drop for Asked<'_> {
    fn drop(&mut self) {
        if !self.settled {
            self.cancel(ABORTED);
        }
    }
}

impl Session {
    fn new(link: Link, identity: Arc<Identity>) -> Arc<Self> {
        Arc::new(Self {
            link,
            identity,
            next: AtomicU64::new(0),
            waiting: Mutex::new(Some(HashMap::new())),
            tasks: Mutex::new(JoinSet::new()),
            server: Mutex::default(),
            tools: Mutex::default(),
            listener: OnceLock::new(),
            recovery: Mutex::default(),
        })
    }

    pub fn spawn(&self, task: impl Future<Output = ()> + Send + 'static) {
        if !self.is_open() {
            return;
        }
        let mut tasks = lock(&self.tasks);
        while tasks.try_join_next().is_some() {}
        tasks.spawn(task);
    }

    pub fn streamable(&self) -> Option<&Streamable> {
        match &self.link {
            Link::Streamable(web) => Some(web),
            _ => None,
        }
    }

    pub fn event_stream(&self) -> Option<&EventStream> {
        match &self.link {
            Link::EventStream(stream) => Some(stream),
            _ => None,
        }
    }

    pub fn is_open(&self) -> bool {
        lock(&self.waiting).is_some()
    }

    fn is_waiting(&self, id: Option<u64>) -> bool {
        let waiting = lock(&self.waiting);
        waiting
            .as_ref()
            .is_some_and(|waiting| id.is_none_or(|id| waiting.contains_key(&id)))
    }

    fn forget(&self, id: u64) {
        if let Some(waiting) = lock(&self.waiting).as_mut() {
            waiting.remove(&id);
        }
    }

    fn settle(&self, id: u64, answer: Result<Value, Failure>) {
        let mut waiting = lock(&self.waiting);
        if let Some(asked) = waiting.as_mut().and_then(|waiting| waiting.remove(&id)) {
            let _ = asked.send(News::Answer(answer));
        }
    }

    pub fn receive(self: &Arc<Self>, message: &Value) {
        match read(message) {
            Some(Message::Request(id, method)) => {
                let reply = match method {
                    "ping" => json!({ "result": {} }),
                    "roots/list" => {
                        let root = json!({ "uri": url_of(&self.identity.folder) });
                        json!({ "result": { "roots": [root] } })
                    }
                    _ => json!({ "error": { "code": -32601, "message": "Method not found" } }),
                };
                let mut reply = reply;
                reply["jsonrpc"] = "2.0".into();
                reply["id"] = id.clone();
                self.post(reply);
            }
            Some(Message::Notice(method, params)) => self.notified(method, params),
            Some(Message::Result(id, result)) => self.settle(id, Ok(result.clone())),
            Some(Message::Refusal(Some(id), code, text)) => {
                let message = text.to_owned();
                self.settle(id, Err(Failure::Rpc { code, message }));
            }
            Some(Message::Refusal(None, ..)) | None => {}
        }
    }

    fn notified(&self, method: &str, params: &Value) {
        if method == "notifications/progress" {
            let token = shape::PROGRESS
                .read(params)
                .map(|_| &params["progressToken"]);
            if let Some(id) = token.and_then(number_of) {
                let waiting = lock(&self.waiting);
                if let Some(asked) = waiting.as_ref().and_then(|waiting| waiting.get(&id)) {
                    let _ = asked.send(News::Progress);
                }
            }
            return;
        }
        let Some(listener) = self.listener.get() else {
            return;
        };
        match method {
            "notifications/message" => {
                if let Some(params) = shape::LOG.read(params) {
                    listener.logged(params);
                }
            }
            "notifications/tools/list_changed" if self.has("tools") => listener.tools_changed(),
            _ => {}
        }
    }

    pub fn ended(&self) {
        self.shut(true);
    }

    fn shut(&self, tell: bool) {
        let Some(waiting) = lock(&self.waiting).take() else {
            return;
        };
        for asked in waiting.into_values() {
            let _ = asked.send(News::Answer(Err(Failure::closed())));
        }
        if let Some(listener) = self.listener.get().filter(|_| tell) {
            listener.closed();
        }
        lock(&self.tasks).abort_all();
    }

    pub async fn close(&self) {
        self.shut(false);
        if let Link::Local(local) = &self.link {
            local.close().await;
        }
    }

    fn has(&self, ability: &str) -> bool {
        lock(&self.server).abilities.contains_key(ability)
    }

    fn post(self: &Arc<Self>, message: Value) {
        let session = self.clone();
        self.spawn(async move {
            let _ = session.send(&message, None).await;
        });
    }

    async fn deliver(
        self: &Arc<Self>,
        message: &Value,
        may_recover: bool,
    ) -> Result<(), Rejection> {
        match &self.link {
            Link::Local(local) => Ok(local.send(message).await?),
            Link::EventStream(stream) => Ok(stream.send(message).await?),
            Link::Streamable(web) => web.send(self, message, may_recover).await,
        }
    }

    async fn send(self: &Arc<Self>, message: &Value, id: Option<u64>) -> Result<(), Failure> {
        let inactive = || Failure::plain("Request is no longer active");
        let recovering = lock(&self.recovery).clone();
        if let Some(recovering) = recovering.filter(|_| !is_opening(message)) {
            recovered(recovering).await?;
            if !self.is_waiting(id) {
                return Err(inactive());
            }
        }
        let expired = match self.deliver(message, true).await {
            Ok(()) => return Ok(()),
            Err(Rejection::Failed(failure)) => return Err(failure),
            Err(Rejection::Expired(session)) => session,
        };
        self.clone().recover(expired).await?;
        if !self.is_waiting(id) {
            return Err(inactive());
        }
        match self.deliver(message, false).await {
            Err(Rejection::Failed(failure)) => Err(failure),
            _ => Ok(()),
        }
    }

    fn claim_recovery(&self, web: &Streamable, expired: &str) -> Claim {
        let mut recovery = lock(&self.recovery);
        if let Some(recovering) = recovery.clone() {
            return Claim::Theirs(recovering);
        }
        if !web.drop_session(expired) {
            return Claim::Done;
        }
        let (done, recovering) = watch::channel(None);
        *recovery = Some(recovering);
        Claim::Mine(done)
    }

    fn recover(
        self: Arc<Self>,
        expired: String,
    ) -> Pin<Box<dyn Future<Output = Result<(), Failure>> + Send>> {
        Box::pin(async move {
            let Link::Streamable(web) = &self.link else {
                return Ok(());
            };
            let done = match self.claim_recovery(web, &expired) {
                Claim::Mine(done) => done,
                Claim::Theirs(recovering) => return recovered(recovering).await,
                Claim::Done => return Ok(()),
            };
            let result = self.initialize().await;
            lock(&self.recovery).take();
            let _ = done.send(Some(result.clone()));
            if result.is_err() {
                self.ended();
            }
            result
        })
    }

    async fn ask(
        self: &Arc<Self>,
        method: &str,
        params: Option<Value>,
        limits: Limits,
    ) -> Result<Value, Failure> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (asked, mut news) = mpsc::unbounded_channel();
        let failing = asked.clone();
        {
            let mut waiting = lock(&self.waiting);
            let waiting = waiting.as_mut();
            let waiting = waiting.ok_or_else(|| Failure::plain("Not connected"))?;
            waiting.insert(id, asked);
        }
        let mut message = json!({ "method": method });
        if let Some(params) = params {
            message["params"] = params;
        }
        if limits.follows_progress {
            message["params"]["_meta"]["progressToken"] = id.into();
        }
        message["jsonrpc"] = "2.0".into();
        message["id"] = id.into();
        let mut asked = Asked {
            session: self,
            id,
            settled: false,
        };
        let session = self.clone();
        self.spawn(async move {
            if let Err(failure) = session.send(&message, Some(id)).await {
                let _ = failing.send(News::Answer(Err(failure)));
            }
        });
        let patience = limits.timeout.unwrap_or(DEFAULT_TIMEOUT);
        let mut deadline = Instant::now() + patience;
        loop {
            tokio::select! {
                biased;
                found = news.recv() => match found {
                    Some(News::Answer(answer)) => {
                        asked.settled = true;
                        self.forget(id);
                        return answer;
                    }
                    Some(News::Progress) if limits.follows_progress => {
                        deadline = Instant::now() + patience;
                    }
                    Some(News::Progress) => {}
                    None => return Err(Failure::closed()),
                },
                () = sleep_until(deadline) => {
                    let failure = Failure::Rpc {
                        code: -32001,
                        message: "Request timed out".to_owned(),
                    };
                    asked.cancel(&format!("McpError: {failure}"));
                    return Err(failure);
                }
            }
        }
    }

    async fn initialize(self: &Arc<Self>) -> Result<(), Failure> {
        let params = json!({
            "protocolVersion": LATEST,
            "capabilities": { "roots": {} },
            "clientInfo": { "name": "tenon", "version": self.identity.version },
        });
        let result = self
            .ask("initialize", Some(params), Limits::default())
            .await?;
        let result = checked(&shape::INITIALIZE, &result, "initialize")?;
        let version = result["protocolVersion"].as_str().unwrap_or_default();
        if !SUPPORTED.contains(&version) {
            return Err(Failure::plain(format!(
                "Server's protocol version is not supported: {version}"
            )));
        }
        {
            let mut server = lock(&self.server);
            let abilities = result["capabilities"].as_object();
            server.abilities = abilities.cloned().unwrap_or_default();
            server.instructions = result["instructions"].as_str().map(str::to_owned);
        }
        match &self.link {
            Link::Local(_) => {}
            Link::Streamable(web) => web.set_version(version),
            Link::EventStream(stream) => stream.set_version(version),
        }
        let notice = json!({ "method": "notifications/initialized", "jsonrpc": "2.0" });
        self.send(&notice, None).await
    }
}

async fn recovered(mut recovering: Recovery) -> Result<(), Failure> {
    let done = recovering.wait_for(Option::is_some).await;
    done.map_or_else(
        |_| Err(Failure::closed()),
        |done| done.clone().unwrap_or(Ok(())),
    )
}

fn checked(shape: &Shape, value: &Value, method: &str) -> Result<Value, Failure> {
    let read = shape.read(value);
    read.ok_or_else(|| Failure::plain(format!("The server sent an invalid answer to {method}")))
}

fn local_of(session: &Session) -> Option<&Local> {
    match &session.link {
        Link::Local(local) => Some(local),
        _ => None,
    }
}

impl Client {
    pub async fn local(program: &Program<'_>, identity: Arc<Identity>) -> Result<Self, Failure> {
        let (local, started) = Local::start(program)?;
        let session = Session::new(Link::Local(local), identity);
        started.follow(&session, local_of);
        Self::opened(session).await
    }

    pub async fn streamable(web: Streamable, identity: Arc<Identity>) -> Result<Self, Failure> {
        Self::opened(Session::new(Link::Streamable(web), identity)).await
    }

    pub async fn event_stream(
        stream: EventStream,
        identity: Arc<Identity>,
    ) -> Result<Self, Failure> {
        let client = Self(Session::new(Link::EventStream(stream), identity));
        if let Link::EventStream(stream) = &client.0.link {
            stream.start(&client.0).await?;
        }
        client.0.initialize().await?;
        Ok(client)
    }

    async fn opened(session: Arc<Session>) -> Result<Self, Failure> {
        let client = Self(session);
        client.0.initialize().await?;
        Ok(client)
    }

    pub fn listen(&self, listener: impl Listener + 'static) {
        let _ = self.0.listener.set(Box::new(listener));
        if !self.0.is_open() {
            if let Some(listener) = self.0.listener.get() {
                listener.closed();
            }
        }
    }

    pub fn has(&self, ability: &str) -> bool {
        self.0.has(ability)
    }

    pub fn instructions(&self) -> Option<String> {
        lock(&self.0.server).instructions.clone()
    }

    pub fn process_id(&self) -> Option<u32> {
        local_of(&self.0).and_then(Local::id)
    }

    pub async fn close(&self) {
        self.0.close().await;
    }

    pub async fn request(
        &self,
        method: &str,
        params: Option<Value>,
        shape: &Shape,
        limits: Limits,
    ) -> Result<Value, Failure> {
        let result = self.0.ask(method, params, limits).await?;
        checked(shape, &result, method)
    }

    pub async fn raw(
        &self,
        method: &str,
        params: Option<Value>,
        limits: Limits,
    ) -> Result<Value, Failure> {
        self.0.ask(method, params, limits).await
    }

    pub fn learn(&self, listed: &[Value], first: bool) -> Result<(), Failure> {
        let mut outputs = Vec::new();
        for tool in listed {
            let name = tool["name"].as_str().unwrap_or_default();
            if let Some(schema) = tool.get("outputSchema") {
                let schema = Schema::new(schema.clone());
                let schema = schema.ok_or_else(|| Failure::plain("can't resolve reference"))?;
                outputs.push((name.to_owned(), schema));
            }
        }
        let mut tools = lock(&self.0.tools);
        if first {
            *tools = Tools::default();
        }
        tools.outputs.extend(outputs);
        let needs = |tool: &&Value| tool["execution"]["taskSupport"] == "required";
        let names = listed.iter().filter(needs);
        let names = names.filter_map(|tool| tool["name"].as_str().map(str::to_owned));
        tools.need_tasks.extend(names);
        Ok(())
    }

    pub async fn call(
        &self,
        name: &str,
        arguments: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, Failure> {
        let refused = |code, message| Err(Failure::Rpc { code, message });
        if lock(&self.0.tools).need_tasks.contains(name) {
            let message = format!("Tool \"{name}\" requires task-based execution. Use client.experimental.tasks.callToolStream() instead.");
            return refused(-32600, message);
        }
        let params = json!({ "name": name, "arguments": arguments });
        let limits = Limits {
            timeout,
            follows_progress: true,
        };
        let mut result = self.0.ask("tools/call", Some(params), limits).await?;
        if let Some(fields) = result.as_object_mut() {
            fields
                .entry("content")
                .or_insert_with(|| Value::Array(Vec::new()));
        }
        let result = checked(&shape::TOOL_RESULT, &result, "tools/call")?;
        let schema = lock(&self.0.tools).outputs.get(name).cloned();
        let Some(schema) = schema else {
            return Ok(result);
        };
        match result.get("structuredContent") {
            Some(content) => match schema.check(content) {
                Ok(()) => Ok(result),
                Err(problems) => {
                    let start = "Structured content does not match the tool's output schema";
                    refused(-32602, format!("{start}: {problems}"))
                }
            },
            None if result["isError"] == true => Ok(result),
            None => {
                let end = "has an output schema but did not return structured content";
                refused(-32600, format!("Tool {name} {end}"))
            }
        }
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        if let Link::Local(local) = &self.0.link {
            local.stop();
        }
        self.0.shut(false);
    }
}
