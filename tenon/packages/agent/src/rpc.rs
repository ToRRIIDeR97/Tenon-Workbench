use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::{json, Value};
use tenon_engine::llm::parse;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

const METHOD_NOT_FOUND: i64 = -32601;
const MAX_MESSAGE_BYTES: usize = 256 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Framing {
    Headers,
    Lines,
}

#[derive(Clone, Debug, PartialEq)]
pub enum RpcError {
    Closed,
    Refused {
        code: i64,
        message: String,
        data: Value,
    },
}

impl fmt::Display for RpcError {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Closed => out.write_str("Connection closed"),
            Self::Refused { message, .. } => out.write_str(message),
        }
    }
}

impl std::error::Error for RpcError {}

pub trait Handler: Send + Sync + 'static {
    fn notified(&self, method: &str, params: Value);
    fn requested(&self, method: &str, params: Value) -> Option<Value>;
    fn closed(&self) {}
}

type Answer = oneshot::Sender<Result<Value, RpcError>>;
type Waiting = Arc<Mutex<Option<HashMap<u64, Answer>>>>;

pub struct Connection {
    outgoing: mpsc::UnboundedSender<Value>,
    waiting: Waiting,
    next: AtomicU64,
}

struct Pending<'a> {
    waiting: &'a Waiting,
    id: u64,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        let mut waiting = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(waiting) = waiting.as_mut() {
            waiting.remove(&self.id);
        }
    }
}

pub(crate) async fn read_line(
    input: &mut (impl AsyncBufReadExt + Unpin),
    limit: usize,
) -> Option<Vec<u8>> {
    let mut line = Vec::new();
    let mut limited = input.take(limit as u64);
    let size = limited.read_until(b'\n', &mut line).await.ok()?;
    (size > 0 && size < limit).then_some(line)
}

async fn read_message(
    input: &mut (impl AsyncBufReadExt + Unpin),
    framing: Framing,
) -> Option<Vec<u8>> {
    if framing == Framing::Lines {
        return read_line(input, MAX_MESSAGE_BYTES).await;
    }
    let mut length = None;
    loop {
        let line = read_line(input, MAX_MESSAGE_BYTES).await?;
        let line = String::from_utf8_lossy(&line);
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                length = value.trim().parse::<usize>().ok();
            }
        }
    }
    let mut body = vec![0; length.filter(|length| *length <= MAX_MESSAGE_BYTES)?];
    input.read_exact(&mut body).await.ok()?;
    Some(body)
}

async fn write_message(
    output: &mut (impl AsyncWrite + Unpin),
    message: &Value,
    framing: Framing,
) -> std::io::Result<()> {
    let body = message.to_string();
    let text = match framing {
        Framing::Headers => format!("Content-Length: {}\r\n\r\n{body}", body.len()),
        Framing::Lines => format!("{body}\n"),
    };
    output.write_all(text.as_bytes()).await?;
    output.flush().await
}

fn settle(waiting: &Waiting, message: &mut Value) {
    let Some(id) = message["id"].as_u64() else {
        return;
    };
    let mut waiting = waiting.lock().unwrap_or_else(PoisonError::into_inner);
    let Some(answer) = waiting.as_mut().and_then(|waiting| waiting.remove(&id)) else {
        return;
    };
    let error = message["error"].take();
    let _ = answer.send(if error.is_object() {
        Err(RpcError::Refused {
            code: error["code"].as_i64().unwrap_or_default(),
            message: error["message"].as_str().unwrap_or_default().to_owned(),
            data: error["data"].clone(),
        })
    } else {
        Ok(message["result"].take())
    });
}

fn answer(handler: &impl Handler, method: &str, message: &mut Value) -> Value {
    let params = message["params"].take();
    let id = message["id"].take();
    match handler.requested(method, params) {
        Some(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        None => {
            let error = format!("Unhandled method {method}");
            let error = json!({ "code": METHOD_NOT_FOUND, "message": error });
            json!({ "jsonrpc": "2.0", "id": id, "error": error })
        }
    }
}

impl Connection {
    pub fn start(
        input: impl AsyncRead + Send + Unpin + 'static,
        mut output: impl AsyncWrite + Send + Unpin + 'static,
        framing: Framing,
        handler: Arc<impl Handler>,
    ) -> Self {
        let (outgoing, mut messages) = mpsc::unbounded_channel::<Value>();
        let waiting: Waiting = Arc::new(Mutex::new(Some(HashMap::new())));
        tokio::spawn(async move {
            while let Some(message) = messages.recv().await {
                if write_message(&mut output, &message, framing).await.is_err() {
                    break;
                }
            }
        });
        let (replies, known) = (outgoing.downgrade(), waiting.clone());
        tokio::spawn(async move {
            let mut input = BufReader::new(input);
            while let Some(body) = read_message(&mut input, framing).await {
                let Some(mut message) = parse(&String::from_utf8_lossy(&body)) else {
                    continue;
                };
                let Some(method) = message["method"].as_str().map(str::to_owned) else {
                    settle(&known, &mut message);
                    continue;
                };
                if message.get("id").is_none() {
                    handler.notified(&method, message["params"].take());
                    continue;
                }
                let reply = answer(&*handler, &method, &mut message);
                if let Some(replies) = replies.upgrade() {
                    let _ = replies.send(reply);
                }
            }
            known.lock().unwrap_or_else(PoisonError::into_inner).take();
            handler.closed();
        });
        Self {
            outgoing,
            waiting,
            next: AtomicU64::new(0),
        }
    }

    pub fn is_open(&self) -> bool {
        let waiting = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        waiting.is_some()
    }

    pub fn notify(&self, method: &str, params: Value) -> Result<(), RpcError> {
        if !self.is_open() {
            return Err(RpcError::Closed);
        }
        let message = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        self.outgoing.send(message).map_err(|_| RpcError::Closed)
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (answer, answered) = oneshot::channel();
        {
            let mut waiting = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
            waiting.as_mut().ok_or(RpcError::Closed)?.insert(id, answer);
        }
        let _pending = Pending {
            waiting: &self.waiting,
            id,
        };
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        self.outgoing.send(message).map_err(|_| RpcError::Closed)?;
        answered.await.unwrap_or(Err(RpcError::Closed))
    }
}
