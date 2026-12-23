use std::time::Duration;

use reqwest::{Client, Response};

const RETRIES: u32 = 2;
const RETRY_DELAY_MS: u64 = 200;
const TRANSIENT: [u16; 6] = [408, 429, 500, 502, 503, 504];

pub async fn get(client: &Client, url: &str, accept: Option<&str>) -> Option<Response> {
    for attempt in 0..=RETRIES {
        if attempt > 0 {
            let delay = RETRY_DELAY_MS << (attempt - 1);
            let jitter = rand::random_range(0.8..1.2);
            tokio::time::sleep(Duration::from_millis(delay).mul_f64(jitter)).await;
        }
        let mut request = client.get(url);
        if let Some(accept) = accept {
            request = request.header("accept", accept);
        }
        match request.send().await {
            Ok(answer) if answer.status().is_success() => return Some(answer),
            Ok(answer) if !TRANSIENT.contains(&answer.status().as_u16()) => return None,
            _ => {}
        }
    }
    None
}
