use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::{json, Map, Value};
use tokio::sync::OnceCell;
use tokio::task::JoinSet;
use tokio::time::Instant;

use super::client::{path_of, url_of, Client, Setup, Wait};
use super::root::Root;
use super::start::{spawn, Launch, Plan, Start, Toolbox};
use super::table::BUILT_IN;
use crate::process::which;
use crate::tools::paths::{relative, Folder};

const SYMBOL_KINDS: [u64; 8] = [5, 12, 6, 11, 13, 14, 23, 10];
const MAX_SYMBOLS: usize = 10;

#[derive(Clone, Debug)]
pub struct Place {
    pub directory: String,
    pub worktree: String,
    pub programs: String,
    pub home: String,
    pub can_download: bool,
    pub uses_ty: bool,
}

impl Place {
    pub fn folder(&self) -> Folder<'_> {
        Folder {
            directory: &self.directory,
            worktree: &self.worktree,
        }
    }
}

#[derive(Clone, Debug)]
struct Custom {
    command: Vec<String>,
    env: Vec<(String, String)>,
    settings: Option<Value>,
}

#[derive(Clone, Debug)]
enum Source {
    BuiltIn(Start),
    Custom(Custom),
}

#[derive(Clone, Debug)]
struct Server {
    id: String,
    extensions: Vec<String>,
    root: Root,
    source: Source,
}

#[derive(Clone, Copy, Debug)]
pub struct Position<'a> {
    pub file: &'a str,
    pub line: u64,
    pub character: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Status {
    pub id: String,
    pub root: String,
}

type Starting = Arc<OnceCell<Option<Arc<Client>>>>;

pub struct Servers<T> {
    place: Place,
    toolbox: T,
    servers: Vec<Server>,
    started: Mutex<HashMap<(String, String), Starting>>,
    clients: Mutex<Vec<Arc<Client>>>,
    updated: Box<dyn Fn() + Send + Sync>,
}

fn texts(value: &Value) -> Option<Vec<String>> {
    let items = value.as_array()?.iter();
    Some(items.filter_map(Value::as_str).map(str::to_owned).collect())
}

fn configured(config: &Value, uses_ty: bool) -> Vec<Server> {
    if config.is_null() || config == false {
        return Vec::new();
    }
    let unused = if uses_ty { "pyright" } else { "ty" };
    let built_in = BUILT_IN.iter().filter(|server| server.id != unused);
    let mut servers: Vec<_> = built_in
        .map(|server| Server {
            id: server.id.to_owned(),
            extensions: server.extensions.iter().map(|&name| name.into()).collect(),
            root: server.root,
            source: Source::BuiltIn(server.start),
        })
        .collect();
    for (id, item) in config.as_object().into_iter().flatten() {
        let known = servers.iter().position(|server| server.id == *id);
        if item["disabled"] == true {
            if let Some(known) = known {
                servers.remove(known);
            }
            continue;
        }
        let env = item["env"].as_object().into_iter().flatten();
        let env = env.filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned())));
        let source = Source::Custom(Custom {
            command: texts(&item["command"]).unwrap_or_default(),
            env: env.collect(),
            settings: item.get("initialization").cloned(),
        });
        let extensions = texts(&item["extensions"]);
        if let Some(server) = known.and_then(|known| servers.get_mut(known)) {
            server.source = source;
            server.extensions = extensions.unwrap_or_else(|| server.extensions.clone());
        } else {
            servers.push(Server {
                id: id.clone(),
                extensions: extensions.unwrap_or_default(),
                root: Root::Folder,
                source,
            });
        }
    }
    servers
}

fn extension_of(file: &str) -> &str {
    let is_separator = |c| c == '/' || (cfg!(windows) && c == '\\');
    let name = file.rsplit(is_separator).next().unwrap_or(file);
    match name.rfind('.') {
        Some(start) if start > 0 && name != ".." => &name[start..],
        _ => file,
    }
}

fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        _ => true,
    }
}

fn flat(answers: Vec<Value>) -> Vec<Value> {
    let items = answers.into_iter().flat_map(|answer| match answer {
        Value::Array(items) => items,
        item => vec![item],
    });
    items.filter(is_truthy).collect()
}

async fn from_each<R, F>(clients: Vec<Arc<Client>>, ask: impl Fn(Arc<Client>) -> F) -> Vec<R>
where
    R: Send + 'static,
    F: Future<Output = R> + Send + 'static,
{
    let mut asked = JoinSet::new();
    for (index, client) in clients.into_iter().enumerate() {
        let answer = ask(client);
        asked.spawn(async move { (index, answer.await) });
    }
    let mut answers = asked.join_all().await;
    answers.sort_by_key(|(index, _)| *index);
    answers.into_iter().map(|(_, answer)| answer).collect()
}

fn at(position: Position<'_>) -> Value {
    json!({
        "textDocument": { "uri": url_of(position.file) },
        "position": { "line": position.line, "character": position.character },
    })
}

impl<T: Toolbox> Servers<T> {
    pub fn new(
        config: &Value,
        place: Place,
        toolbox: T,
        updated: impl Fn() + Send + Sync + 'static,
    ) -> Self {
        Self {
            servers: configured(config, place.uses_ty),
            place,
            toolbox,
            started: Mutex::default(),
            clients: Mutex::default(),
            updated: Box::new(updated),
        }
    }

    fn started(&self, root: &str, id: &str) -> Starting {
        let key = (root.to_owned(), id.to_owned());
        let mut started = self.started.lock().unwrap_or_else(PoisonError::into_inner);
        started.entry(key).or_default().clone()
    }

    fn connected(&self) -> Vec<Arc<Client>> {
        let clients = self.clients.lock().unwrap_or_else(PoisonError::into_inner);
        clients.clone()
    }

    fn matching<'a>(&'a self, file: &'a str) -> impl Iterator<Item = (&'a Server, String)> + 'a {
        let extension = extension_of(file);
        let servers = self.servers.iter().filter(move |server| {
            server.extensions.is_empty() || server.extensions.iter().any(|name| name == extension)
        });
        servers.filter_map(|server| {
            let root = server.root.find(file, &self.place.folder())?;
            let is_broken = matches!(self.started(&root, &server.id).get(), Some(None));
            (!root.is_empty() && !is_broken).then_some((server, root))
        })
    }

    pub fn roots(&self, file: &str) -> Vec<(String, String)> {
        let found = self.matching(file);
        found
            .map(|(server, root)| (server.id.clone(), root))
            .collect()
    }

    pub fn handles(&self, file: &str) -> bool {
        self.matching(file).next().is_some()
    }

    async fn start(&self, server: &Server, root: &str) -> Option<Arc<Client>> {
        let (plan, env) = match &server.source {
            Source::BuiltIn(start) => {
                let launch = Launch {
                    root,
                    folder: self.place.folder(),
                    programs: &self.place.programs,
                    home: &self.place.home,
                    can_download: self.place.can_download,
                    toolbox: &self.toolbox,
                };
                (launch.plan(*start).await?, &[][..])
            }
            Source::Custom(custom) => {
                let (program, args) = custom.command.split_first()?;
                let found = which(program, Path::new(&self.place.programs));
                let plan = Plan {
                    program: found.unwrap_or_else(|| program.clone()),
                    args: args.to_vec(),
                    settings: custom.settings.clone(),
                };
                (plan, &custom.env[..])
            }
        };
        let mut running = spawn(&plan, root, env)?;
        let setup = Setup {
            server: &server.id,
            root,
            directory: &self.place.directory,
            process: running.id(),
            settings: plan.settings,
        };
        let (input, output) = running.pipes()?;
        let client = Client::start(input, output, setup).await.ok()?;
        let client = Arc::new(client.running(running));
        let mut clients = self.clients.lock().unwrap_or_else(PoisonError::into_inner);
        clients.push(client.clone());
        drop(clients);
        (self.updated)();
        Some(client)
    }

    async fn clients(&self, file: &str) -> Vec<Arc<Client>> {
        let mut found = Vec::new();
        if !self.place.folder().has(file) {
            return found;
        }
        for (server, root) in self.matching(file) {
            let starting = self.started(&root, &server.id);
            let client = starting.get_or_init(|| self.start(server, &root)).await;
            found.extend(client.clone());
        }
        found
    }

    pub fn status(&self) -> Vec<Status> {
        let clients = self.connected();
        let status = clients.iter().map(|client| Status {
            id: client.server.clone(),
            root: relative(&self.place.directory, &client.root),
        });
        status.collect()
    }

    pub async fn touch(&self, file: &str, wait: Option<Wait>) {
        let clients = self.clients(file).await;
        from_each(clients, |client| {
            let file = file.to_owned();
            async move {
                let after = Instant::now();
                if let (Ok(version), Some(wait)) = (client.open(&file), wait) {
                    client.wait(&file, version, wait, after).await;
                }
            }
        })
        .await;
    }

    pub fn diagnostics(&self) -> Map<String, Value> {
        let mut found = Map::new();
        for client in self.connected() {
            for (file, items) in client.diagnostics() {
                let known = found
                    .entry(file)
                    .or_insert_with(|| Value::Array(Vec::new()));
                if let (Value::Array(known), Value::Array(items)) = (known, items) {
                    known.extend(items);
                }
            }
        }
        found
    }

    async fn ask(&self, file: &str, method: &'static str, params: Value) -> Vec<Value> {
        from_each(self.clients(file).await, |client| {
            let params = params.clone();
            async move { client.request(method, params).await.unwrap_or_default() }
        })
        .await
    }

    pub async fn hover(&self, position: Position<'_>) -> Vec<Value> {
        self.ask(position.file, "textDocument/hover", at(position))
            .await
    }

    pub async fn find(&self, method: &'static str, position: Position<'_>) -> Vec<Value> {
        flat(self.ask(position.file, method, at(position)).await)
    }

    pub async fn references(&self, position: Position<'_>) -> Vec<Value> {
        let mut params = at(position);
        params["context"] = json!({ "includeDeclaration": true });
        flat(
            self.ask(position.file, "textDocument/references", params)
                .await,
        )
    }

    pub async fn document_symbols(&self, url: &str) -> Vec<Value> {
        let Some(file) = path_of(url) else {
            return Vec::new();
        };
        let params = json!({ "textDocument": { "uri": url } });
        flat(self.ask(&file, "textDocument/documentSymbol", params).await)
    }

    pub async fn workspace_symbols(&self, query: &str) -> Vec<Value> {
        let found = from_each(self.connected(), |client| {
            let params = json!({ "query": query });
            async move {
                let answer = client.request("workspace/symbol", params).await;
                let Ok(Value::Array(symbols)) = answer else {
                    return Vec::new();
                };
                let is_shown = |symbol: &Value| {
                    let kind = symbol["kind"].as_u64();
                    kind.is_some_and(|kind| SYMBOL_KINDS.contains(&kind))
                };
                let symbols = symbols.into_iter().filter(is_shown);
                symbols.take(MAX_SYMBOLS).collect::<Vec<_>>()
            }
        });
        found.await.into_iter().flatten().collect()
    }

    pub async fn calls(&self, method: &'static str, position: Position<'_>) -> Vec<Value> {
        let clients = self.clients(position.file).await;
        let answers = from_each(clients, |client| {
            let params = at(position);
            async move {
                let prepare = "textDocument/prepareCallHierarchy";
                let items = client.request(prepare, params).await.unwrap_or_default();
                let Some(item) = items.as_array().and_then(|items| items.first()) else {
                    return Value::Null;
                };
                let params = json!({ "item": item });
                client.request(method, params).await.unwrap_or_default()
            }
        });
        flat(answers.await)
    }
}
