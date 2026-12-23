use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use reqwest::Url;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::task::AbortHandle;
use tokio::time::timeout;

use super::oauth::{CALLBACK_PATH, CALLBACK_PORT};

const PAGE: &str = include_str!("callback.html");
const CLOSE: &str =
    "\n    <script>setTimeout(function(){try{window.close()}catch(e){}},2500)</script>";
const PATIENCE: Duration = Duration::from_secs(5 * 60);
const READ_PATIENCE: Duration = Duration::from_secs(10);
const MAX_HEAD_BYTES: usize = 64 * 1024;

type Reply = oneshot::Sender<Result<String, String>>;

struct Waiting {
    name: String,
    reply: Reply,
}

#[derive(Default)]
struct Desk {
    place: Option<(u16, String)>,
    server: Option<AbortHandle>,
    waiting: HashMap<String, Waiting>,
}

#[derive(Clone, Default)]
pub struct Callbacks(Arc<Mutex<Desk>>);

fn escaped(text: &str) -> String {
    let text = text.replace('&', "&amp;").replace('<', "&lt;");
    let text = text.replace('>', "&gt;").replace('"', "&quot;");
    text.replace('\'', "&#39;")
}

fn page(problem: Option<&str>) -> String {
    let good = problem.is_none();
    let detail = problem.unwrap_or_default().trim();
    let pick = |right, wrong| if good { right } else { wrong };
    let fields = [
        ("{status}", pick("success", "error")),
        (
            "{headline}",
            pick("Authorization successful", "Authorization failed"),
        ),
        (
            "{message}",
            pick(
                "Tenon Workbench is now connected to MCP.",
                "Tenon Workbench couldn't finish connecting to MCP.",
            ),
        ),
        (
            "{footnote}",
            pick(
                "You can close this window.",
                "Close this window and try again from Tenon Workbench.",
            ),
        ),
        ("{script}", pick(CLOSE, "")),
        ("{hidden}", if detail.is_empty() { " hidden" } else { "" }),
    ];
    let page = fields
        .into_iter()
        .fold(PAGE.trim_end().to_owned(), |page, (name, value)| {
            page.replace(name, value)
        });
    page.replace("{detail}", &escaped(detail))
}

pub fn place_of(redirect: Option<&str>) -> (u16, String) {
    let url = redirect.and_then(|redirect| Url::parse(redirect).ok());
    let Some(url) = url else {
        return (CALLBACK_PORT, CALLBACK_PATH.to_owned());
    };
    let secure = url.scheme() == "https";
    let port = url.port().unwrap_or(if secure { 443 } else { 80 });
    (port, url.path().to_owned())
}

impl Desk {
    fn take(&mut self, state: &str) -> Option<Reply> {
        let waiting = self.waiting.remove(state)?;
        Some(waiting.reply)
    }

    fn rest(&mut self) {
        if self.waiting.is_empty() {
            if let Some(server) = self.server.take() {
                server.abort();
            }
        }
    }

    fn answer(&mut self, target: &str) -> (u16, String) {
        let path = self.place.as_ref().map(|(_, path)| path.as_str());
        let url = Url::parse("http://localhost").and_then(|base| base.join(target));
        let Ok(url) = url.map_err(|_| ()).and_then(|url| {
            let here = Some(url.path()) == path;
            here.then_some(url).ok_or(())
        }) else {
            return (404, "Not found".to_owned());
        };
        let field = |name: &str| {
            let mut fields = url.query_pairs();
            let (_, value) = fields.find(|(known, _)| known == name)?;
            (!value.is_empty()).then(|| value.into_owned())
        };
        let refused = |message: &str| (400, page(Some(message)));
        let Some(state) = field("state") else {
            return refused("Missing required state parameter - potential CSRF attack");
        };
        if let Some(error) = field("error") {
            let message = field("error_description").unwrap_or(error);
            if let Some(reply) = self.take(&state) {
                let _ = reply.send(Err(message.clone()));
            }
            self.rest();
            return (200, page(Some(&message)));
        }
        let Some(code) = field("code") else {
            return refused("No authorization code provided");
        };
        let Some(reply) = self.take(&state) else {
            return refused("Invalid or expired state parameter - potential CSRF attack");
        };
        let _ = reply.send(Ok(code));
        self.rest();
        (200, page(None))
    }
}

async fn serve(desk: Callbacks, mut stream: TcpStream) {
    let mut head = Vec::new();
    let mut chunk = [0; 4096];
    while !head.windows(4).any(|end| end == b"\r\n\r\n") {
        match timeout(READ_PATIENCE, stream.read(&mut chunk)).await {
            Ok(Ok(size)) if size > 0 && head.len() < MAX_HEAD_BYTES => {
                head.extend_from_slice(&chunk[..size]);
            }
            _ => return,
        }
    }
    let head = String::from_utf8_lossy(&head).into_owned();
    let target = head.split(' ').nth(1).unwrap_or("/");
    let (status, body) = desk.desk().answer(target);
    let (reason, kind) = match status {
        200 => ("OK", "text/html; charset=utf-8"),
        400 => ("Bad Request", "text/html; charset=utf-8"),
        _ => ("Not Found", "text/plain; charset=utf-8"),
    };
    let size = body.len();
    let answer = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: {kind}\r\nContent-Length: {size}\r\nConnection: close\r\n\r\n{body}");
    let _ = stream.write_all(answer.as_bytes()).await;
    let _ = stream.shutdown().await;
}

impl Callbacks {
    fn desk(&self) -> MutexGuard<'_, Desk> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub async fn ensure_running(&self, redirect: Option<&str>) -> Result<(), String> {
        let place = place_of(redirect);
        {
            let mut desk = self.desk();
            if desk.server.is_some() {
                if desk.place.as_ref() == Some(&place) {
                    return Ok(());
                }
                if let Some(server) = desk.server.take() {
                    server.abort();
                }
                for (_, waiting) in desk.waiting.drain() {
                    let stopped = "OAuth callback server stopped".to_owned();
                    let _ = waiting.reply.send(Err(stopped));
                }
            }
        }
        let port = place.0;
        if TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
            return Ok(());
        }
        let listener = TcpListener::bind(("127.0.0.1", port)).await;
        let listener = listener.map_err(|error| error.to_string())?;
        let callbacks = self.clone();
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serve(callbacks.clone(), stream));
            }
        });
        let mut desk = self.desk();
        desk.place = Some(place);
        desk.server = Some(server.abort_handle());
        Ok(())
    }

    pub fn expect(&self, state: &str, name: &str) -> oneshot::Receiver<Result<String, String>> {
        let (reply, answered) = oneshot::channel();
        let name = name.to_owned();
        let waiting = Waiting { name, reply };
        self.desk().waiting.insert(state.to_owned(), waiting);
        answered
    }

    pub async fn code(
        &self,
        state: &str,
        answered: oneshot::Receiver<Result<String, String>>,
    ) -> Result<String, String> {
        if let Ok(answer) = timeout(PATIENCE, answered).await {
            return answer.unwrap_or_else(|_| Err("Authorization cancelled".to_owned()));
        }
        let mut desk = self.desk();
        desk.take(state);
        desk.rest();
        Err("OAuth callback timeout - authorization took too long".to_owned())
    }

    pub fn cancel(&self, name: &str) {
        let mut desk = self.desk();
        let mut waiting = desk.waiting.iter();
        let state = waiting.find(|(_, waiting)| waiting.name == name);
        let state = state.map(|(state, _)| state.clone());
        if let Some(reply) = state.and_then(|state| desk.take(&state)) {
            let _ = reply.send(Err("Authorization cancelled".to_owned()));
            desk.rest();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_callback_place() {
        let usual = (19876, "/mcp/oauth/callback".to_owned());
        assert_eq!(place_of(None), usual);
        assert_eq!(place_of(Some("nope")), usual);
        assert_eq!(place_of(Some("https://a.test")), (443, "/".to_owned()));
        assert_eq!(place_of(Some("http://a.test:81/b")), (81, "/b".to_owned()));
    }

    #[test]
    fn only_a_known_state_gets_the_code() {
        let callbacks = Callbacks::default();
        callbacks.desk().place = Some((1, "/back".to_owned()));
        let mut answered = callbacks.expect("s", "server");
        let ask = |target: &str| callbacks.desk().answer(target);
        assert_eq!(ask("/other?state=s&code=c").0, 404);
        assert_eq!(ask("/back?code=c").0, 400);
        assert_eq!(ask("/back?state=t&code=c").0, 400);
        assert_eq!(ask("/back?state=s").0, 400);
        assert!(answered.try_recv().is_err());
        let (status, page) = ask("/back?state=s&code=c%201");
        assert!(status == 200 && page.contains("connected to MCP"));
        assert_eq!(answered.try_recv().unwrap(), Ok("c 1".to_owned()));
        let (_, page) = ask("/back?state=s&error=x&error_description=%3Cb%3E");
        assert!(page.contains("&lt;b&gt;") && !page.contains("<b>"));
    }
}
