use crate::logging::{self, Level};
use crate::sessions;
use base64::Engine as _;
use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{
    HeaderMap, HeaderName, HeaderValue, ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS, AUTHORIZATION, CONNECTION, CONTENT_ENCODING,
    CONTENT_LENGTH, CONTENT_TYPE, HOST, LINK, ORIGIN, UPGRADE, VARY,
};
use hyper::http::request::Parts;
use hyper::{Method, Request, Response, StatusCode, Version};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tenon_engine::files;
use tenon_engine::knowledge::{vault_migrate, vault_read, vault_write};
use tenon_engine::planner::{project_write, projects, store, timelines};
use tenon_engine::workspace::{self, Instructions};

const CALENDAR: &str = "/second-brain/calendar";
const PROJECTS: &str = "/second-brain/projects";
const PROJECT: &str = "/second-brain/project";
const PROJECT_COVER: &str = "/second-brain/project/cover";
const PROJECT_ICON: &str = "/second-brain/project/icon";
const INSTRUCTIONS: &str = "/second-brain/instructions";
const FILE: &str = "/file";
const FILE_CONTENT: &str = "/file/content";
const THREADS: &str = "/session";
const ALL_THREADS: &str = "/experimental/session";
const THREAD_INDEX: &str = "/api/session";
const CURRENT_PROJECT: &str = "/project/current";
const VAULT: &str = "/second-brain/vault";
const VAULT_PAGES: &str = "/second-brain/vault/pages";
const VAULT_PAGE: &str = "/second-brain/vault/page";
const VAULT_MOVE: &str = "/second-brain/vault/page/move";
const VAULT_HISTORY: &str = "/second-brain/vault/page/history";
const VAULT_BACKLINKS: &str = "/second-brain/vault/backlinks";
const VAULT_TIMELINE: &str = "/second-brain/vault/timeline";
const VAULT_LOG: &str = "/second-brain/vault/log";
const VAULT_CONFLICTS: &str = "/second-brain/vault/conflicts";
const VAULT_TRUST: Duration = Duration::from_secs(10);
const PROJECT_TRUST: Duration = Duration::from_secs(10);
const VAULT_LIMIT: usize = 16;
const INFO_LIMIT: usize = 64 * 1024;
const PROJECT_LIMIT: usize = 1_000;
const MAX_BODY: u64 = 32 * 1024 * 1024;
const RENDERER_ORIGINS: [&str; 2] = ["oc://renderer", "http://oc.localhost"];
const LOOPBACK_ORIGINS: [&str; 2] = ["http://localhost:", "http://127.0.0.1:"];
const HOP_BY_HOP: [&str; 8] =
    ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

type Body = BoxBody<Bytes, hyper::Error>;
type Failure = Box<dyn std::error::Error + Send + Sync>;

struct Upstream {
    authority: String,
    authorization: HeaderValue,
    client: Client<HttpConnector, Body>,
    vaults: Mutex<HashMap<PathBuf, Vault>>,
    sessions: Option<Arc<sessions::Store>>,
    projects: Mutex<HashMap<PathBuf, (String, Instant)>>,
}

#[derive(Clone)]
struct Vault {
    directory: PathBuf,
    id: String,
    checked: Instant,
    reader: Arc<Mutex<vault_read::Reader>>,
}

struct Target {
    directory: PathBuf,
    origin: Option<HeaderValue>,
    extra: HashMap<&'static str, String>,
}

enum Served {
    Done(Response<Body>),
    Pass(Body),
}

pub async fn start(authority: &str, password: &str, database: Option<PathBuf>) -> std::io::Result<String> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    let token = base64::engine::general_purpose::STANDARD.encode(format!("opencode:{password}"));
    let upstream = Arc::new(Upstream {
        authority: authority.to_string(),
        authorization: HeaderValue::from_str(&format!("Basic {token}")).map_err(std::io::Error::other)?,
        client: Client::builder(TokioExecutor::new()).build_http(),
        vaults: Mutex::new(HashMap::new()),
        sessions: database.map(|file| Arc::new(sessions::Store::new(file))),
        projects: Mutex::new(HashMap::new()),
    });
    tokio::spawn(async move {
        loop {
            let stream = match listener.accept().await {
                Ok((stream, _)) => stream,
                Err(_) => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            };
            let _ = stream.set_nodelay(true);
            let upstream = upstream.clone();
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |request| {
                    let upstream = upstream.clone();
                    async move { handle(request, upstream).await.map_err(std::io::Error::other) }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .with_upgrades()
                    .await;
            });
        }
    });
    Ok(format!("http://127.0.0.1:{port}"))
}

async fn handle(request: Request<Incoming>, upstream: Arc<Upstream>) -> Result<Response<Body>, Failure> {
    let upstream = upstream.as_ref();
    if request.headers().contains_key(UPGRADE) {
        return tunnel(request, upstream).await;
    }
    let path = request.uri().path();
    if [PROJECTS, PROJECT, PROJECT_COVER, PROJECT_ICON, INSTRUCTIONS].contains(&path) && request.method() == Method::GET {
        let (parts, body) = request.into_parts();
        let served = match parts.uri.path() {
            PROJECTS => project_list(&parts, upstream).await,
            INSTRUCTIONS => instructions(&parts, upstream).await,
            PROJECT => project_read(&parts, upstream, projects::read).await,
            PROJECT_COVER => project_read(&parts, upstream, |directory, id| projects::image(directory, id, true)).await,
            _ => project_read(&parts, upstream, |directory, id| projects::image(directory, id, false)).await,
        };
        return match served {
            Some(response) => Ok(response),
            None => forward(Request::from_parts(parts, body.boxed()), upstream).await,
        };
    }
    if let Some(extra) = vault_query(path).filter(|_| request.method() == Method::GET) {
        let (parts, body) = request.into_parts();
        return match vault(&parts, upstream, extra).await {
            Some(response) => Ok(response),
            None => forward(Request::from_parts(parts, body.boxed()), upstream).await,
        };
    }
    if let Some(extra) = vault_change(request.method(), path) {
        let (parts, body) = request.into_parts();
        return match vault_write(&parts, body, upstream, extra).await {
            Served::Done(response) => Ok(response),
            Served::Pass(body) => forward(Request::from_parts(parts, body), upstream).await,
        };
    }
    if [THREADS, ALL_THREADS, THREAD_INDEX].contains(&path) && request.method() == Method::GET {
        let (parts, body) = request.into_parts();
        let served = match parts.uri.path() {
            THREADS => project_threads(&parts, upstream).await,
            ALL_THREADS => all_threads(&parts, upstream).await,
            _ => thread_index(&parts, upstream).await,
        };
        return match served {
            Some(response) => Ok(response),
            None => forward(Request::from_parts(parts, body.boxed()), upstream).await,
        };
    }
    if let Some(route) = sessions::route(path).filter(|_| request.method() == Method::GET) {
        let (parts, body) = request.into_parts();
        return match session_read(&parts, upstream, route).await {
            Some(response) => Ok(response),
            None => forward(Request::from_parts(parts, body.boxed()), upstream).await,
        };
    }
    if [FILE, FILE_CONTENT].contains(&path) && request.method() == Method::GET {
        let (parts, body) = request.into_parts();
        return match file_read(&parts, upstream).await {
            Some(response) => Ok(response),
            None => forward(Request::from_parts(parts, body.boxed()), upstream).await,
        };
    }
    if let Some(extra) = project_change(request.method(), path) {
        let (parts, body) = request.into_parts();
        return match project_changed(&parts, body, upstream, extra).await {
            Served::Done(response) => Ok(response),
            Served::Pass(body) => forward(Request::from_parts(parts, body), upstream).await,
        };
    }
    if path != CALENDAR {
        return forward(request.map(BodyExt::boxed), upstream).await;
    }
    let (parts, body) = request.into_parts();
    match calendar(&parts, body, upstream).await {
        Served::Done(response) => Ok(response),
        Served::Pass(body) => forward(Request::from_parts(parts, body), upstream).await,
    }
}

async fn calendar(parts: &Parts, body: Incoming, upstream: &Upstream) -> Served {
    let Some(target) = admit(parts, &upstream.authorization, &[]) else {
        return Served::Pass(body.boxed());
    };
    if parts.method == Method::GET {
        let directory = target.directory.clone();
        return match tokio::task::spawn_blocking(move || store::read(&directory)).await {
            Ok(Ok(read)) => {
                report(&read.notes);
                Served::Done(snapshot(read.snapshot, target.origin))
            }
            _ => Served::Pass(body.boxed()),
        };
    }
    if parts.method != Method::PUT {
        return Served::Pass(body.boxed());
    }
    let bytes = match json_body(parts, body).await {
        Ok(bytes) => bytes,
        Err(served) => return served,
    };
    let directory = target.directory.clone();
    let source = bytes.clone();
    let saved = tokio::task::spawn_blocking(move || {
        let text = std::str::from_utf8(&source).ok()?;
        store::save_payload(&directory, text, &revision())?.ok()
    })
    .await
    .ok()
    .flatten();
    let Some(saved) = saved else {
        return Served::Pass(Full::new(bytes).map_err(|never| match never {}).boxed());
    };
    report(&saved.notes);
    if saved.touched.as_ref().is_none_or(|touched| !touched.is_empty()) {
        let directory = target.directory.clone();
        let synced = tokio::task::spawn_blocking(move || timelines::sync(&directory, saved.touched.as_deref())).await;
        sync_report(synced.ok());
    }
    Served::Done(snapshot(saved.snapshot, target.origin))
}

async fn json_body(parts: &Parts, body: Incoming) -> Result<Bytes, Served> {
    let length = single(&parts.headers, CONTENT_LENGTH.as_str())
        .flatten()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|length| *length <= MAX_BODY);
    let json = single(&parts.headers, CONTENT_TYPE.as_str()).flatten().is_some_and(|value| {
        value.split(';').next().is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"))
    });
    let (Some(length), true, false) = (length, json, parts.headers.contains_key(CONTENT_ENCODING)) else {
        return Err(Served::Pass(body.boxed()));
    };
    match Limited::new(body, length as usize).collect().await {
        Ok(collected) => Ok(collected.to_bytes()),
        Err(_) => Err(Served::Done(empty(StatusCode::BAD_REQUEST))),
    }
}

async fn project_read(
    parts: &Parts,
    upstream: &Upstream,
    read: fn(&Path, &str) -> Option<String>,
) -> Option<Response<Body>> {
    let target = admit(parts, &upstream.authorization, &["id"])?;
    let directory = target.directory.clone();
    let id = target.extra.get("id")?.clone();
    let body = tokio::task::spawn_blocking(move || read(&directory, &id)).await.ok()??;
    Some(snapshot(body, target.origin))
}

async fn instructions(parts: &Parts, upstream: &Upstream) -> Option<Response<Body>> {
    let target = admit(parts, &upstream.authorization, &[])?;
    let directory = target.directory.clone();
    let body = tokio::task::spawn_blocking(move || instructions_body(&directory)).await.ok()??;
    Some(snapshot(body, target.origin))
}

fn instructions_body(directory: &Path) -> Option<String> {
    let content = match workspace::read_instructions(directory).ok()? {
        Instructions::Found(text) => Some(text),
        Instructions::Missing => None,
        Instructions::Refused(_) => return None,
    };
    let file = directory.join(workspace::INSTRUCTIONS);
    Some(json!({ "path": file.to_string_lossy(), "content": content }).to_string())
}

async fn project_list(parts: &Parts, upstream: &Upstream) -> Option<Response<Body>> {
    let target = admit(parts, &upstream.authorization, &[])?;
    let directory = target.directory.clone();
    let listed = tokio::task::spawn_blocking(move || {
        projects::Listing::for_responses().list(&directory, Some(PROJECT_LIMIT))
    })
    .await
    .ok()?;
    skipped_report(&listed.skipped);
    Some(snapshot(listed.json, target.origin))
}

fn vault_query(path: &str) -> Option<&'static [&'static str]> {
    Some(match path {
        VAULT_PAGES => &["project", "search"],
        VAULT_PAGE | VAULT_BACKLINKS => &["path"],
        VAULT_HISTORY => &["path", "revision"],
        VAULT_TIMELINE | VAULT_LOG => &["project"],
        VAULT_CONFLICTS => &[],
        _ => return None,
    })
}

fn thread_filter(extra: &HashMap<&'static str, String>) -> Option<sessions::Filter> {
    let flag = |name: &str| match extra.get(name).map(String::as_str) {
        None | Some("false") => Some(false),
        Some("true") => Some(true),
        Some(_) => None,
    };
    Some(sessions::Filter {
        directory: None,
        project: None,
        roots: flag("roots")?,
        archived: flag("archived")?,
        search: extra.get("search").cloned(),
        limit: match extra.get("limit") {
            Some(value) => Some(sessions::page_limit(value)?),
            None => None,
        },
    })
}

fn named_directory(parts: &Parts) -> bool {
    url::form_urlencoded::parse(parts.uri.query().unwrap_or("").as_bytes())
        .find(|(key, _)| key == "directory")
        .is_some_and(|(_, value)| !value.is_empty())
}

async fn project_threads(parts: &Parts, upstream: &Upstream) -> Option<Response<Body>> {
    let store = upstream.sessions.clone()?;
    let target = admit(parts, &upstream.authorization, &["roots", "search", "limit"])?;
    let mut filter = thread_filter(&target.extra)?;
    if named_directory(parts) {
        filter.directory = Some(target.directory.to_str()?.to_string());
    }
    filter.project = Some(current_project(parts, upstream, &target.directory).await?);
    let page = tokio::task::spawn_blocking(move || store.project_threads(&filter)).await.ok()??;
    Some(snapshot(page.body, target.origin))
}

async fn all_threads(parts: &Parts, upstream: &Upstream) -> Option<Response<Body>> {
    const EXTRA: &[&str] = &["roots", "search", "limit", "archived"];
    let store = upstream.sessions.clone()?;
    let (filter, origin) = if named_directory(parts) {
        let target = admit(parts, &upstream.authorization, EXTRA)?;
        let mut filter = thread_filter(&target.extra)?;
        if !target.directory.is_dir() {
            return None;
        }
        filter.directory = Some(target.directory.to_str()?.to_string());
        (filter, target.origin)
    } else {
        if ["x-tenon-directory", "x-opencode-directory"].iter().any(|name| parts.headers.contains_key(*name)) {
            return None;
        }
        let origin = trusted(parts, &upstream.authorization)?;
        (thread_filter(&plain_query(parts, EXTRA)?)?, origin)
    };
    let page = tokio::task::spawn_blocking(move || store.all_threads(&filter)).await.ok()??;
    let mut response = snapshot(page.body, origin);
    if let Some(cursor) = page.next {
        response.headers_mut().insert("x-next-cursor", HeaderValue::from_str(&cursor).ok()?);
    }
    Some(response)
}

async fn thread_index(parts: &Parts, upstream: &Upstream) -> Option<Response<Body>> {
    let store = upstream.sessions.clone()?;
    let origin = trusted(parts, &upstream.authorization)?;
    let mut query = plain_query(parts, &["order", "search", "directory", "limit", "cursor"])?;
    let mut browse = sessions::Browse {
        limit: match query.get("limit") {
            Some(value) => Some(sessions::page_limit(value)?),
            None => None,
        },
        order: query.remove("order"),
        search: query.remove("search"),
        directory: query.remove("directory"),
        anchor: None,
    };
    if let Some(cursor) = query.get("cursor") {
        browse.resume(cursor)?;
    }
    let page = tokio::task::spawn_blocking(move || store.browse(&browse)).await.ok()??;
    Some(snapshot(page.body, origin))
}

fn plain_query(parts: &Parts, names: &[&'static str]) -> Option<HashMap<&'static str, String>> {
    let mut found = HashMap::new();
    for (key, value) in url::form_urlencoded::parse(parts.uri.query().unwrap_or("").as_bytes()) {
        let name = names.iter().find(|name| **name == key)?;
        if found.insert(*name, value.into_owned()).is_some() {
            return None;
        }
    }
    Some(found)
}

async fn current_project(parts: &Parts, upstream: &Upstream, directory: &Path) -> Option<String> {
    if let Some((id, checked)) = locked(&upstream.projects).get(directory) {
        if checked.elapsed() < PROJECT_TRUST {
            return Some(id.clone());
        }
    }
    let checked = Instant::now();
    let info = ask(parts, upstream, CURRENT_PROJECT, directory).await?;
    let id = info["id"].as_str()?.to_string();
    let mut projects = locked(&upstream.projects);
    projects.retain(|_, (_, checked)| checked.elapsed() < PROJECT_TRUST);
    projects.insert(directory.to_path_buf(), (id.clone(), checked));
    Some(id)
}

async fn session_read(parts: &Parts, upstream: &Upstream, route: sessions::Route) -> Option<Response<Body>> {
    let store = upstream.sessions.clone()?;
    let origin = trusted(parts, &upstream.authorization)?;
    let paged = matches!(route, sessions::Route::Messages(_));
    let mut query: Vec<(String, String)> = Vec::new();
    for (key, value) in url::form_urlencoded::parse(parts.uri.query().unwrap_or("").as_bytes()) {
        let known = key == "directory" || (paged && (key == "limit" || key == "before"));
        if !known || query.iter().any(|(name, _)| *name == key) {
            return None;
        }
        query.push((key.into_owned(), value.into_owned()));
    }
    let find = |name: &str| query.iter().find(|(key, _)| key == name).map(|(_, value)| value.clone());
    let limit = match find("limit") {
        Some(value) => Some(sessions::page_limit(&value)?),
        None => None,
    };
    let before = find("before");
    if before.is_some() && limit.is_none() {
        return None;
    }
    let page = tokio::task::spawn_blocking(move || store.read(&route, limit, before.as_deref())).await.ok()??;
    let mut response = snapshot(page.body, origin);
    if let Some(cursor) = page.next {
        match query.iter_mut().find(|(key, _)| key == "before") {
            Some((_, value)) => value.clone_from(&cursor),
            None => query.push(("before".into(), cursor.clone())),
        }
        let search = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(&query).finish();
        let host = single(&parts.headers, HOST.as_str())??;
        let link = format!("<http://{host}{}?{search}>; rel=\"next\"", parts.uri.path());
        let headers = response.headers_mut();
        headers.insert(ACCESS_CONTROL_EXPOSE_HEADERS, HeaderValue::from_static("Link, X-Next-Cursor"));
        headers.insert(LINK, HeaderValue::from_str(&link).ok()?);
        headers.insert("x-next-cursor", HeaderValue::from_str(&cursor).ok()?);
    }
    Some(response)
}

async fn file_read(parts: &Parts, upstream: &Upstream) -> Option<Response<Body>> {
    let target = admit(parts, &upstream.authorization, &["path"])?;
    let path = target.extra.get("path")?.clone();
    let directory = target.directory.clone();
    let read = if parts.uri.path() == FILE { files::list } else { files::read };
    let body = tokio::task::spawn_blocking(move || read(&directory, &path)).await.ok()??;
    Some(snapshot(body, target.origin))
}

fn project_change(method: &Method, path: &str) -> Option<&'static [&'static str]> {
    Some(match (method.as_str(), path) {
        ("POST", PROJECTS) | ("PUT" | "DELETE", INSTRUCTIONS) | ("PUT", FILE_CONTENT) => &[],
        ("PATCH", PROJECT) | ("PUT" | "DELETE", PROJECT_COVER | PROJECT_ICON) => &["id"],
        _ => return None,
    })
}

async fn project_changed(parts: &Parts, body: Incoming, upstream: &Upstream, extra: &[&'static str]) -> Served {
    let Some(target) = admit(parts, &upstream.authorization, extra) else {
        return Served::Pass(body.boxed());
    };
    if extra.len() != target.extra.len() {
        return Served::Pass(body.boxed());
    }
    let bytes = match change_body(parts, body).await {
        Ok(bytes) => bytes,
        Err(served) => return served,
    };
    let source = bytes.clone();
    let path = parts.uri.path().to_string();
    let removing = parts.method == Method::DELETE;
    let Target { directory, origin, extra } = target;
    let saved = tokio::task::spawn_blocking(move || {
        let payload = std::str::from_utf8(&source).ok()?;
        let id = extra.get("id").map(String::as_str).unwrap_or_default();
        let cover = path == PROJECT_COVER;
        match (path.as_str(), removing) {
            (PROJECTS, _) => project_write::create(&directory, payload, &revision()).ok(),
            (FILE_CONTENT, _) => files::write(&directory, payload),
            (PROJECT, _) => project_write::update(&directory, id, payload).ok(),
            (INSTRUCTIONS, false) => {
                project_write::write_instructions(&directory, payload).ok()?;
                instructions_body(&directory)
            }
            (INSTRUCTIONS, true) => {
                project_write::remove_instructions(&directory).ok()?;
                instructions_body(&directory)
            }
            (_, false) => project_write::write_image(&directory, id, cover, payload).ok(),
            (_, true) => project_write::remove_image(&directory, id, cover).ok(),
        }
    })
    .await
    .ok()
    .flatten();
    match saved {
        Some(json) => Served::Done(snapshot(json, origin)),
        None => Served::Pass(Full::new(bytes).map_err(|never| match never {}).boxed()),
    }
}

async fn change_body(parts: &Parts, body: Incoming) -> Result<Bytes, Served> {
    if parts.method != Method::DELETE {
        return json_body(parts, body).await;
    }
    if hyper::body::Body::is_end_stream(&body) {
        return Ok(Bytes::new());
    }
    Err(Served::Pass(body.boxed()))
}

fn vault_change(method: &Method, path: &str) -> Option<&'static [&'static str]> {
    Some(match (method.as_str(), path) {
        ("PUT", VAULT_PAGE) => &["path"],
        ("DELETE", VAULT_PAGE) => &["path", "expectedRevision"],
        ("POST", VAULT_MOVE) => &[],
        ("PUT", VAULT_TIMELINE) => &["project"],
        _ => return None,
    })
}

async fn vault_write(parts: &Parts, body: Incoming, upstream: &Upstream, extra: &[&'static str]) -> Served {
    let Some(target) = admit(parts, &upstream.authorization, extra) else {
        return Served::Pass(body.boxed());
    };
    let Some(vault) = opened_vault(parts, upstream, &target.directory).await else {
        return Served::Pass(body.boxed());
    };
    let bytes = match change_body(parts, body).await {
        Ok(bytes) => bytes,
        Err(served) => return served,
    };
    let source = bytes.clone();
    let uri = parts.uri.clone();
    let removing = parts.method == Method::DELETE;
    let Target { directory, origin, extra } = target;
    let written = tokio::task::spawn_blocking(move || {
        if !vault_ready(&directory, &vault) {
            return None;
        }
        let payload = std::str::from_utf8(&source).ok()?;
        let value = |name| extra.get(name).map(String::as_str);
        let base = &vault.directory;
        match (uri.path(), value("expectedRevision")) {
            (VAULT_PAGE, Some(expected)) => vault_write::remove(base, value("path")?, expected),
            (VAULT_PAGE, None) if removing => return None,
            (VAULT_PAGE, None) => vault_write::page(base, value("path")?, payload, &revision()),
            (VAULT_MOVE, _) => vault_write::relocate(base, payload),
            _ => vault_write::timeline(base, value("project")?, payload),
        }
        .ok()
    })
    .await
    .ok()
    .flatten();
    let Some(written) = written else {
        return Served::Pass(Full::new(bytes).map_err(|never| match never {}).boxed());
    };
    for (message, path, error) in written.warnings {
        logging::write("gateway", message, json!({ "path": path, "error": error }), Level::Warn);
    }
    Served::Done(snapshot(written.json, origin))
}

fn vault_ready(workspace: &Path, vault: &Vault) -> bool {
    vault_read::is_workspace(&vault.directory, &vault.id) && vault_migrate::sources(workspace).is_empty()
}

async fn vault(parts: &Parts, upstream: &Upstream, extra: &[&'static str]) -> Option<Response<Body>> {
    let target = admit(parts, &upstream.authorization, extra)?;
    let vault = opened_vault(parts, upstream, &target.directory).await?;
    let path = parts.uri.path().to_string();
    let Target { directory, origin, extra } = target;
    let body = tokio::task::spawn_blocking(move || vault_body(&path, &directory, &vault, &extra)).await.ok()??;
    Some(snapshot(body, origin))
}

fn vault_body(
    path: &str,
    workspace: &Path,
    vault: &Vault,
    query: &HashMap<&'static str, String>,
) -> Option<String> {
    if !vault_ready(workspace, vault) {
        return None;
    }
    let value = |name| query.get(name).map(String::as_str);
    let directory = &vault.directory;
    match path {
        VAULT_PAGES => {
            let (json, skipped) = locked(&vault.reader).list(value("project"), value("search"));
            skipped_pages(&skipped);
            Some(json)
        }
        VAULT_BACKLINKS => {
            let (json, skipped) = locked(&vault.reader).backlinks(value("path")?).ok()?;
            skipped_pages(&skipped);
            Some(json)
        }
        VAULT_PAGE => vault_read::page(directory, value("path")?).ok(),
        VAULT_HISTORY => vault_read::history(directory, value("path")?, value("revision")).ok(),
        VAULT_TIMELINE => vault_read::timeline(directory, value("project")?),
        VAULT_LOG => vault_read::log(directory, value("project")?),
        _ => Some(vault_read::conflicts(directory)),
    }
}

async fn ask(parts: &Parts, upstream: &Upstream, path: &str, directory: &Path) -> Option<serde_json::Value> {
    let encoded: String = percent_encoding::utf8_percent_encode(directory.to_str()?, percent_encoding::NON_ALPHANUMERIC).to_string();
    let query = url::form_urlencoded::Serializer::new(String::new()).append_pair("directory", &encoded).finish();
    let mut request = Request::get(format!("{path}?{query}"))
        .body(Full::new(Bytes::new()).map_err(|never| match never {}).boxed())
        .ok()?;
    for name in [AUTHORIZATION, HOST, ORIGIN] {
        if let Some(value) = parts.headers.get(&name) {
            request.headers_mut().insert(name, value.clone());
        }
    }
    let response = forward(request, upstream).await.ok()?;
    if response.status() != StatusCode::OK {
        return None;
    }
    let bytes = Limited::new(response.into_body(), INFO_LIMIT).collect().await.ok()?.to_bytes();
    serde_json::from_slice(&bytes).ok()
}

async fn opened_vault(parts: &Parts, upstream: &Upstream, workspace: &Path) -> Option<Vault> {
    let known = locked(&upstream.vaults).get(workspace).cloned();
    if let Some(vault) = known.as_ref().filter(|vault| vault.checked.elapsed() < VAULT_TRUST) {
        return Some(vault.clone());
    }
    let checked = Instant::now();
    let info = ask(parts, upstream, VAULT, workspace).await?;
    let directory = Path::new(info["root"].as_str()?).join(info["workspace"]["folder"].as_str()?);
    let mut vaults = locked(&upstream.vaults);
    let reader = vaults
        .values()
        .find(|vault| vault.directory == directory)
        .map(|vault| vault.reader.clone())
        .unwrap_or_else(|| Arc::new(Mutex::new(vault_read::Reader::new(&directory))));
    let vault = Vault { directory, id: info["workspace"]["id"].as_str()?.to_string(), checked, reader };
    if vaults.len() >= VAULT_LIMIT && !vaults.contains_key(workspace) {
        let oldest = vaults.iter().min_by_key(|(_, vault)| vault.checked).map(|(key, _)| key.clone());
        oldest.and_then(|key| vaults.remove(&key));
    }
    vaults.insert(workspace.to_path_buf(), vault.clone());
    Some(vault)
}

fn locked<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn skipped_pages(skipped: &vault_read::Skipped) {
    for (path, error) in skipped {
        logging::write(
            "gateway",
            "Skipping unreadable vault page",
            json!({ "path": path, "error": error }),
            Level::Warn,
        );
    }
}

fn trusted(parts: &Parts, authorization: &HeaderValue) -> Option<Option<HeaderValue>> {
    let headers = &parts.headers;
    let mut auth = headers.get_all(AUTHORIZATION).iter();
    if auth.next() != Some(authorization) || auth.next().is_some() {
        return None;
    }
    if let Some(host) = single(headers, HOST.as_str())? {
        if !loopback_host(host) {
            return None;
        }
    }
    let origin = single(headers, ORIGIN.as_str())?;
    if origin.is_some_and(|origin| !allowed_origin(origin)) {
        return None;
    }
    Some(origin.and_then(|origin| HeaderValue::from_str(origin).ok()))
}

fn admit(parts: &Parts, authorization: &HeaderValue, extra: &[&'static str]) -> Option<Target> {
    let origin = trusted(parts, authorization)?;
    let headers = &parts.headers;
    let mut query = None;
    let mut found = HashMap::new();
    for (key, value) in url::form_urlencoded::parse(parts.uri.query().unwrap_or("").as_bytes()) {
        if let Some(name) = extra.iter().find(|name| **name == key) {
            if found.insert(*name, value.into_owned()).is_some() {
                return None;
            }
            continue;
        }
        if key != "directory" {
            return None;
        }
        query.get_or_insert(value);
    }
    let raw = match query.filter(|value| !value.is_empty()) {
        Some(value) => value.into_owned(),
        None => {
            let tenon = single(headers, "x-tenon-directory")?.filter(|value| !value.is_empty());
            let legacy = single(headers, "x-opencode-directory")?.filter(|value| !value.is_empty());
            tenon.or(legacy)?.to_string()
        }
    };
    let decoded = store::windows_path(&decode_component(&raw));
    if !Path::new(&decoded).is_absolute() {
        return None;
    }
    Some(Target {
        directory: store::resolve_directory(&decoded).ok()?,
        origin,
        extra: found,
    })
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<Option<&'a str>> {
    let mut values = headers.get_all(name).iter();
    let first = values.next();
    if values.next().is_some() {
        return None;
    }
    match first {
        None => Some(None),
        Some(value) => value.to_str().ok().map(Some),
    }
}

fn loopback_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    ["127.0.0.1", "localhost", "[::1]"].iter().any(|name| {
        host.strip_prefix(name).is_some_and(|rest| {
            rest.is_empty()
                || rest.strip_prefix(':').is_some_and(|port| !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit()))
        })
    })
}

fn allowed_origin(origin: &str) -> bool {
    RENDERER_ORIGINS.contains(&origin)
        || LOOPBACK_ORIGINS.iter().any(|prefix| {
            origin
                .strip_prefix(prefix)
                .is_some_and(|port| !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit()))
        })
}

fn decode_component(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != b'%' {
            out.push(bytes[index]);
            index += 1;
            continue;
        }
        let pair = bytes.get(index + 1..index + 3).filter(|pair| pair.iter().all(u8::is_ascii_hexdigit));
        let Some(value) = pair.and_then(|pair| u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()) else {
            return input.to_string();
        };
        out.push(value);
        index += 3;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn revision() -> String {
    let time = SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_millis()).unwrap_or_default();
    let random: u128 = rand::random::<u128>() >> 48;
    let value = ((time & 0xFFFF_FFFF_FFFF) << 80) | random;
    (0..26).map(|index| CROCKFORD[((value >> (125 - index * 5)) & 31) as usize] as char).collect()
}

fn report(notes: &store::Notes) {
    if notes.migrated {
        logging::write("gateway", "Moved the Second Brain calendar into .tenon", serde_json::Value::Null, Level::Info);
    }
    if let Some(reason) = notes.moved_aside {
        logging::write(
            "gateway",
            "Moved an undecodable Second Brain calendar aside",
            json!({ "path": ".tenon/calendar-v1.json", "reason": reason }),
            Level::Warn,
        );
    }
}

fn sync_report(synced: Option<Result<timelines::Synced, store::StoreError>>) {
    let failed = match synced {
        Some(Ok(synced)) => {
            report(&synced.notes);
            skipped_report(&synced.skipped);
            synced.failure.is_some()
        }
        _ => true,
    };
    if failed {
        logging::write(
            "gateway",
            "Second Brain project timeline sync failed; project timelines may be stale",
            serde_json::Value::Null,
            Level::Warn,
        );
    }
}

fn skipped_report(skipped: &[timelines::Skipped]) {
    for card in skipped {
        match card.error {
            Some(error) => logging::write(
                "gateway",
                "Skipping unreadable Project card",
                json!({ "path": card.path, "error": error }),
                Level::Warn,
            ),
            None => logging::write(
                "gateway",
                "Skipping Project card whose id does not match its path",
                json!({ "path": card.path }),
                Level::Warn,
            ),
        }
    }
}

fn snapshot(body: String, origin: Option<HeaderValue>) -> Response<Body> {
    let mut response = Response::new(Full::new(Bytes::from(body)).map_err(|never| match never {}).boxed());
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if let Some(origin) = origin {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    headers.insert(VARY, HeaderValue::from_static("Origin"));
    response
}

fn empty(status: StatusCode) -> Response<Body> {
    let mut response = Response::new(Full::new(Bytes::new()).map_err(|never| match never {}).boxed());
    *response.status_mut() = status;
    response
}

fn strip(headers: &mut HeaderMap) {
    let named: Vec<HeaderName> = headers
        .get_all(CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|name| HeaderName::from_bytes(name.trim().as_bytes()).ok())
        .collect();
    for name in HOP_BY_HOP {
        headers.remove(name);
    }
    for name in named {
        headers.remove(name);
    }
}

async fn forward(request: Request<Body>, upstream: &Upstream) -> Result<Response<Body>, Failure> {
    let (mut parts, body) = request.into_parts();
    let changing = ![Method::GET, Method::HEAD, Method::OPTIONS].contains(&parts.method);
    if changing {
        locked(&upstream.projects).clear();
    }
    let path = parts.uri.path_and_query().map(|value| value.as_str()).unwrap_or("/");
    parts.uri = format!("http://{}{path}", upstream.authority).parse()?;
    parts.version = Version::HTTP_11;
    parts.extensions = Default::default();
    strip(&mut parts.headers);
    let response = upstream.client.request(Request::from_parts(parts, body)).await?;
    if changing {
        locked(&upstream.projects).clear();
    }
    let (mut parts, body) = response.into_parts();
    strip(&mut parts.headers);
    Ok(Response::from_parts(parts, body.boxed()))
}

async fn tunnel(mut request: Request<Incoming>, upstream: &Upstream) -> Result<Response<Body>, Failure> {
    let downstream = hyper::upgrade::on(&mut request);
    let (mut parts, body) = request.into_parts();
    parts.uri = parts.uri.path_and_query().map(|value| value.as_str()).unwrap_or("/").parse()?;
    parts.version = Version::HTTP_11;
    parts.extensions = Default::default();
    let stream = tokio::net::TcpStream::connect(&upstream.authority).await?;
    let _ = stream.set_nodelay(true);
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(connection.with_upgrades());
    let mut response = sender.send_request(Request::from_parts(parts, body)).await?;
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        let upstream = hyper::upgrade::on(&mut response);
        tokio::spawn(async move {
            let (Ok(client), Ok(server)) = tokio::join!(downstream, upstream) else { return };
            let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(client), &mut TokioIo::new(server)).await;
        });
    }
    let (parts, body) = response.into_parts();
    Ok(Response::from_parts(parts, body.boxed()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parts(uri: &str, headers: &[(&str, &str)]) -> Parts {
        let mut builder = Request::get(uri);
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        builder.body(()).expect("request").into_parts().0
    }

    #[test]
    fn decodes_components_like_javascript() {
        assert_eq!(decode_component("%2Ftmp%2Fa%20b"), "/tmp/a b");
        assert_eq!(decode_component("%E2%9C%93"), "\u{2713}");
        assert_eq!(decode_component("100%"), "100%");
        assert_eq!(decode_component("%+f"), "%+f");
        assert_eq!(decode_component("%ED%A0%80"), "%ED%A0%80");
        assert_eq!(decode_component("%zz/x%41"), "%zz/x%41");
    }

    #[test]
    fn checks_hosts_and_origins() {
        for host in ["127.0.0.1:4096", "localhost", "LOCALHOST:1", "[::1]:80", "[::1]"] {
            assert!(loopback_host(host), "{host}");
        }
        for host in ["127.1:4", "example.com", "127.0.0.1:x", "127.0.0.1:", "[::2]:1", "localhost.evil:1"] {
            assert!(!loopback_host(host), "{host}");
        }
        for origin in ["oc://renderer", "http://oc.localhost", "http://localhost:5173", "http://127.0.0.1:1"] {
            assert!(allowed_origin(origin), "{origin}");
        }
        for origin in ["http://localhost", "https://localhost:1", "http://evil.com", "null", "http://127.0.0.1:1/"] {
            assert!(!allowed_origin(origin), "{origin}");
        }
    }

    #[test]
    fn admits_only_the_exact_desktop_request() {
        let auth = HeaderValue::from_static("Basic b3BlbmNvZGU6cw==");
        let dir = std::env::temp_dir();
        let shown = dir.to_string_lossy().to_string();
        let query = url::form_urlencoded::Serializer::new(String::new()).append_pair("directory", &shown).finish();
        let uri = format!("http://127.0.0.1:1{CALENDAR}?{query}");
        let base = [("authorization", "Basic b3BlbmNvZGU6cw=="), ("host", "127.0.0.1:1")];
        let admitted = admit(&parts(&uri, &base), &auth, &[]).expect("admitted");
        assert_eq!(admitted.directory, store::resolve_directory(&shown).unwrap());
        assert!(admitted.origin.is_none());
        let with_origin = [base[0], base[1], ("origin", "oc://renderer")];
        assert!(admit(&parts(&uri, &with_origin), &auth, &[]).expect("origin").origin.is_some());
        let encoded: String = url::form_urlencoded::byte_serialize(shown.as_bytes()).collect();
        let header = [base[0], base[1], ("x-opencode-directory", encoded.as_str())];
        assert!(admit(&parts(&format!("http://127.0.0.1:1{CALENDAR}"), &header), &auth, &[]).is_some());
        assert!(admit(&parts(&uri, &[base[1]]), &auth, &[]).is_none());
        assert!(admit(&parts(&uri, &[("authorization", "Basic eA=="), base[1]]), &auth, &[]).is_none());
        assert!(admit(&parts(&uri, &[base[0], ("host", "example.com")]), &auth, &[]).is_none());
        assert!(admit(&parts(&uri, &[base[0], base[1], ("origin", "http://evil.com")]), &auth, &[]).is_none());
        assert!(admit(&parts(&format!("{uri}&workspace=w"), &base), &auth, &[]).is_none());
        assert!(admit(&parts(&format!("{uri}&auth_token=t"), &base), &auth, &[]).is_none());
        assert!(admit(&parts(&format!("http://127.0.0.1:1{CALENDAR}"), &base), &auth, &[]).is_none());
        assert!(admit(&parts(&format!("http://127.0.0.1:1{CALENDAR}?directory=relative"), &base), &auth, &[]).is_none());
        let id: &[&'static str] = &["id"];
        assert_eq!(admit(&parts(&format!("{uri}&id=project_A"), &base), &auth, id).and_then(|target| target.extra.get("id").cloned()).as_deref(), Some("project_A"));
        assert!(admit(&parts(&uri, &base), &auth, id).is_some_and(|target| target.extra.is_empty()));
        assert!(admit(&parts(&format!("{uri}&id=project_A&id=project_B"), &base), &auth, id).is_none());
        assert!(admit(&parts(&format!("{uri}&id=project_A"), &base), &auth, &[]).is_none());
    }

    async fn upstream(request: Request<Incoming>, seen: Arc<std::sync::Mutex<Vec<String>>>) -> Result<Response<Body>, std::convert::Infallible> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut request = request;
        seen.lock().unwrap().push(format!("{} {}", request.method(), request.uri()));
        if !request.headers().contains_key(UPGRADE) {
            return Ok(Response::new(Full::new(Bytes::from_static(b"upstream")).map_err(|never| match never {}).boxed()));
        }
        let upgrade = hyper::upgrade::on(&mut request);
        tokio::spawn(async move {
            let Ok(io) = upgrade.await else { return };
            let mut io = TokioIo::new(io);
            let mut buffer = [0u8; 4];
            if io.read_exact(&mut buffer).await.is_ok() {
                let _ = io.write_all(&buffer).await;
            }
        });
        let mut response = empty(StatusCode::SWITCHING_PROTOCOLS);
        response.headers_mut().insert(CONNECTION, HeaderValue::from_static("upgrade"));
        response.headers_mut().insert(UPGRADE, HeaderValue::from_static("echo"));
        Ok(response)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn serves_the_calendar_and_proxies_everything_else() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let authority = listener.local_addr().unwrap().to_string();
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let log = log.clone();
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |request| upstream(request, log.clone()));
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .with_upgrades()
                        .await;
                });
            }
        });
        let gateway = start(&authority, "pw", None).await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let directory = dir.path().to_string_lossy().to_string();
        let calendar = format!("{gateway}{CALENDAR}?directory={}", url::form_urlencoded::byte_serialize(directory.as_bytes()).collect::<String>());
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        let health = client.get(format!("{gateway}/global/health")).send().await.unwrap();
        assert_eq!(health.text().await.unwrap(), "upstream");

        let read = client.get(&calendar).basic_auth("opencode", Some("pw")).header("origin", "oc://renderer").send().await.unwrap();
        assert_eq!(read.headers()["access-control-allow-origin"], "oc://renderer");
        assert_eq!(read.headers()["vary"], "Origin");
        assert_eq!(read.text().await.unwrap(), r#"{"version":2,"revision":"","events":[],"tasks":[]}"#);

        let anonymous = client.get(&calendar).send().await.unwrap();
        assert_eq!(anonymous.text().await.unwrap(), "upstream");

        let card = dir.path().join(".tenon/projects/project_X1/project.md");
        std::fs::create_dir_all(card.parent().unwrap()).unwrap();
        std::fs::write(&card, "---\nid: project_X1\ntitle: X\noutcome: Y\nstatus: active\n---\n").unwrap();
        let event = r#"{"events":[{"id":"e1","title":"T","date":"2026-03-04","projectId":"project_X1","source":"local","syncState":"local"}],"tasks":[]}"#;
        let saved = client
            .put(&calendar)
            .basic_auth("opencode", Some("pw"))
            .header("content-type", "application/json")
            .body(event)
            .send()
            .await
            .unwrap();
        assert_eq!(saved.status(), 200);
        assert!(saved.text().await.unwrap().contains(r#""projectId":"project_X1""#));
        let timeline = std::fs::read_to_string(dir.path().join(".tenon/projects/project_X1/timeline/calendar.json")).unwrap();
        assert!(timeline.contains(r#""id": "e1""#));
        assert!(dir.path().join(".tenon/calendar-v1.json").exists());

        let projects = calendar.replacen(CALENDAR, PROJECTS, 1);
        let listed = client.get(&projects).basic_auth("opencode", Some("pw")).send().await.unwrap();
        assert_eq!(listed.headers()["content-type"], "application/json");
        let listed: serde_json::Value = serde_json::from_str(&listed.text().await.unwrap()).unwrap();
        assert_eq!(listed[0]["id"], "project_X1");
        assert_eq!(listed[0]["name"], "X");
        assert_eq!(listed.as_array().map(Vec::len), Some(1));
        let created = client.post(&projects).basic_auth("opencode", Some("pw")).body("{}").send().await.unwrap();
        assert_eq!(created.text().await.unwrap(), "upstream");
        assert_eq!(client.get(&projects).send().await.unwrap().text().await.unwrap(), "upstream");
        let project = format!("{}&id=project_X1", calendar.replacen(CALENDAR, PROJECT, 1));
        let read = client.get(&project).basic_auth("opencode", Some("pw")).send().await.unwrap();
        let read: serde_json::Value = serde_json::from_str(&read.text().await.unwrap()).unwrap();
        assert_eq!(read["id"], "project_X1");
        let cover = project.replacen(PROJECT, PROJECT_COVER, 1);
        let cover = client.get(&cover).basic_auth("opencode", Some("pw")).send().await.unwrap();
        assert_eq!(cover.text().await.unwrap(), r#"{"dataUrl":null}"#);
        let missing = project.replace("project_X1", "project_NONE");
        assert_eq!(client.get(&missing).basic_auth("opencode", Some("pw")).send().await.unwrap().text().await.unwrap(), "upstream");

        let instructions = calendar.replacen(CALENDAR, INSTRUCTIONS, 1);
        let agents = store::resolve_directory(&directory).unwrap().join("AGENTS.md");
        let absent = client.get(&instructions).basic_auth("opencode", Some("pw")).send().await.unwrap().text().await.unwrap();
        assert_eq!(absent, json!({ "path": agents.to_string_lossy(), "content": null }).to_string());
        std::fs::write(dir.path().join("AGENTS.md"), "\u{FEFF}Be kind").unwrap();
        let found = client.get(&instructions).basic_auth("opencode", Some("pw")).send().await.unwrap().text().await.unwrap();
        assert_eq!(found, json!({ "path": agents.to_string_lossy(), "content": "Be kind" }).to_string());
        std::fs::write(dir.path().join("AGENTS.md"), vec![b'a'; 256 * 1024 + 1]).unwrap();
        let large = client.get(&instructions).basic_auth("opencode", Some("pw")).send().await.unwrap().text().await.unwrap();
        assert_eq!(large, "upstream");

        let mut stream = tokio::net::TcpStream::connect(gateway.trim_start_matches("http://")).await.unwrap();
        stream.write_all(b"GET /pty HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n").await.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            let mut byte = [0u8; 1];
            stream.read_exact(&mut byte).await.unwrap();
            head.push(byte[0]);
        }
        assert!(head.starts_with(b"HTTP/1.1 101"));
        stream.write_all(b"ping").await.unwrap();
        let mut echo = [0u8; 4];
        stream.read_exact(&mut echo).await.unwrap();
        assert_eq!(&echo, b"ping");

        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.iter().filter(|line| line.starts_with("GET /second-brain/calendar")).count(), 1);
        assert!(!seen.iter().any(|line| line.starts_with("POST /second-brain/calendar/timelines")));
        assert!(seen.iter().any(|line| line == "GET /pty"));
        assert_eq!(seen.iter().filter(|line| line.starts_with("GET /second-brain/projects")).count(), 1);
        assert_eq!(seen.iter().filter(|line| line.starts_with("POST /second-brain/projects")).count(), 1);
        assert_eq!(seen.iter().filter(|line| line.starts_with("GET /second-brain/project?")).count(), 1);
        assert_eq!(seen.iter().filter(|line| line.starts_with("GET /second-brain/instructions")).count(), 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn serves_vault_reads_once_the_server_has_opened_the_vault() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("Work");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("workspace.json"), r#"{"version":1,"id":"workspace_1","name":"Work"}"#).unwrap();
        std::fs::write(folder.join("Home.md"), "# Home\nHi").unwrap();
        let info = json!({ "root": root.path().to_string_lossy(), "workspace": { "id": "workspace_1", "name": "Work", "folder": "Work" } }).to_string();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let authority = listener.local_addr().unwrap().to_string();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (log, info) = (log.clone(), info.clone());
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |request: Request<Incoming>| {
                        let path = request.uri().path().to_string();
                        let body = if path == VAULT { info.clone() } else { "upstream".into() };
                        locked(&log).push(path);
                        async move { Ok::<_, std::convert::Infallible>(snapshot(body, None)) }
                    });
                    let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
                });
            }
        });
        let gateway = start(&authority, "pw", None).await.unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let directory: String = url::form_urlencoded::byte_serialize(workspace.path().to_string_lossy().as_bytes()).collect();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let get = |path: &str, query: &str| {
            let request = client.get(format!("{gateway}{path}?directory={directory}{query}")).basic_auth("opencode", Some("pw"));
            async move { request.send().await.unwrap().text().await.unwrap() }
        };
        let pages = get(VAULT_PAGES, "").await;
        assert!(pages.contains(r#""path":"Home.md""#), "{pages}");
        assert!(get(VAULT_PAGE, "&path=Home.md").await.contains(r##""body":"# Home\nHi""##));
        assert_eq!(get(VAULT_CONFLICTS, "").await, "[]");
        assert_eq!(*locked(&seen), [VAULT]);

        let put = |body: &str| {
            let request = client
                .put(format!("{gateway}{VAULT_PAGE}?directory={directory}&path=New.md"))
                .basic_auth("opencode", Some("pw"))
                .header("content-type", "application/json")
                .body(body.to_string());
            async move { request.send().await.unwrap().text().await.unwrap() }
        };
        let made = put(r#"{"body":"one","create":true}"#).await;
        let page: serde_json::Value = serde_json::from_str(&made).unwrap();
        assert_eq!(page["body"], "one\n");
        assert_eq!(put(r#"{"body":"two","expectedRevision":"stale"}"#).await, "upstream");
        assert_eq!(put(r#"{"body":2}"#).await, "upstream");
        assert!(folder.join("New.md").exists());
        let revision = page["revision"].as_str().unwrap();
        let removed = client
            .delete(format!("{gateway}{VAULT_PAGE}?directory={directory}&path=New.md&expectedRevision={revision}"))
            .basic_auth("opencode", Some("pw"));
        assert_eq!(removed.send().await.unwrap().text().await.unwrap(), r#"{"removed":true}"#);
        assert!(!folder.join("New.md").exists());

        std::fs::write(workspace.path().join("a.txt"), " hi ").unwrap();
        assert_eq!(get(FILE_CONTENT, "&path=a.txt").await, r#"{"type":"text","content":"hi"}"#);
        assert!(get(FILE, "&path=").await.contains(r#""path":"a.txt""#));
        assert_eq!(get(FILE_CONTENT, "&path=..%2Fa.txt").await, "upstream");
        assert_eq!(get(FILE, "").await, "upstream");

        assert_eq!(get(VAULT_PAGE, "&path=None.md").await, "upstream");
        assert_eq!(get(VAULT_PAGE, "").await, "upstream");
        let note = workspace.path().join("notes/late.md");
        std::fs::create_dir_all(note.parent().unwrap()).unwrap();
        std::fs::write(&note, "# Late").unwrap();
        assert_eq!(get(VAULT_PAGES, "").await, "upstream");
        std::fs::remove_file(&note).unwrap();
        assert!(get(VAULT_PAGES, "").await.contains("Home.md"));
        std::fs::write(folder.join("workspace.json"), r#"{"version":1,"id":"workspace_2","name":"Work"}"#).unwrap();
        assert_eq!(get(VAULT_PAGES, "").await, "upstream");
        assert_eq!(locked(&seen).iter().filter(|path| *path == VAULT).count(), 1);
    }

    #[test]
    fn revisions_are_sortable_ulids() {
        let first = revision();
        std::thread::sleep(Duration::from_millis(2));
        let second = revision();
        assert_eq!(first.len(), 26);
        assert!(first.bytes().all(|byte| CROCKFORD.contains(&byte)));
        assert!(first[..10] < second[..10]);
    }
}
