use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

pub type Reply = Pin<Box<dyn Future<Output = (StatusCode, Value)> + Send>>;
pub type Handler = Arc<dyn Fn(String, Value) -> Reply + Send + Sync>;

pub struct Endpoint {
    pub url: String,
    pub token: String,
}

pub const TOO_LARGE: &str = "body_too_large";

fn same(given: &[u8], expected: &[u8]) -> bool {
    given.len() == expected.len() && given.iter().zip(expected).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

fn answer(status: StatusCode, body: Value) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(body.to_string())))
        .expect("endpoint response")
}

async fn handle(request: Request<Incoming>, expected: Arc<Vec<u8>>, limit: usize, handler: Handler) -> Response<Full<Bytes>> {
    let given = request.headers().get("authorization").map(|value| value.as_bytes().to_vec()).unwrap_or_default();
    if request.method() != Method::POST || request.headers().contains_key("origin") || !same(&given, &expected) {
        return answer(StatusCode::FORBIDDEN, json!({ "error": "Forbidden" }));
    }
    let path = request.uri().path().to_string();
    let body = match Limited::new(request.into_body(), limit).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => {
            let mut response = answer(StatusCode::PAYLOAD_TOO_LARGE, json!({ "error": TOO_LARGE }));
            response.headers_mut().insert("connection", "close".parse().expect("header"));
            return response;
        }
    };
    let input: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice::<Value>(&body) {
            Ok(value) if value.is_object() => value,
            Ok(_) => json!({}),
            Err(error) => return answer(StatusCode::OK, json!({ "error": error.to_string() })),
        }
    };
    let (status, body) = handler(path, input).await;
    answer(status, body)
}

pub async fn start(limit: usize, handler: Handler) -> std::io::Result<Endpoint> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    let token = crate::oauth::random_token(32);
    let expected = Arc::new(format!("Bearer {token}").into_bytes());
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { continue };
            let (expected, handler) = (expected.clone(), handler.clone());
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |request| {
                    let (expected, handler) = (expected.clone(), handler.clone());
                    async move { Ok::<_, std::convert::Infallible>(handle(request, expected, limit, handler).await) }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(hyper_util::rt::TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    Ok(Endpoint { url: format!("http://127.0.0.1:{port}"), token })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn requires_token_post_and_no_origin() {
        let handler: Handler = Arc::new(|path, input| Box::pin(async move { (StatusCode::OK, json!({ "path": path, "input": input })) }));
        let endpoint = start(16, handler).await.unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let auth = format!("Bearer {}", endpoint.token);
        let url = format!("{}/search", endpoint.url);
        assert_eq!(client.post(&url).send().await.unwrap().status(), 403);
        assert_eq!(client.get(&url).header("authorization", &auth).send().await.unwrap().status(), 403);
        assert_eq!(client.post(&url).header("authorization", &auth).header("origin", "http://x").send().await.unwrap().status(), 403);
        let ok: Value = client.post(&url).header("authorization", &auth).body("{\"a\":1}").send().await.unwrap().json().await.unwrap();
        assert_eq!(ok, json!({ "path": "/search", "input": { "a": 1 } }));
        let large = client.post(&url).header("authorization", &auth).body("x".repeat(64)).send().await.unwrap();
        assert_eq!(large.status(), 413);
    }
}
