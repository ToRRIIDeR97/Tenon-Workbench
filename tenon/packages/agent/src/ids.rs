use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rand::Rng;

const LETTERS: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const RANDOM_LENGTH: usize = 14;

static LAST: Mutex<(u64, u64)> = Mutex::new((0, 0));

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

fn sequence(time: u64) -> u64 {
    let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *last = if last.0 == time {
        (time, last.1 + 1)
    } else {
        (time, 1)
    };
    time.wrapping_mul(0x1000).wrapping_add(last.1)
}

fn write(prefix: &str, sequence: u64) -> String {
    let mut random = rand::rng();
    let tail: String = (0..RANDOM_LENGTH)
        .map(|_| char::from(LETTERS[random.random_range(0..LETTERS.len())]))
        .collect();
    format!("{prefix}_{:012x}{tail}", sequence & 0xffff_ffff_ffff)
}

pub fn ascending(prefix: &str) -> String {
    write(prefix, sequence(now() as u64))
}

pub fn descending(prefix: &str) -> String {
    write(prefix, !sequence(now() as u64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sorts_ids_by_creation() {
        let ids: Vec<_> = (0..500).map(|_| ascending("evt")).collect();
        assert!(ids.windows(2).all(|pair| pair[0] < pair[1]));
        assert!(ids.iter().all(|id| id.len() == 30));
        let ids: Vec<_> = (0..500).map(|_| descending("ses")).collect();
        assert!(ids.windows(2).all(|pair| pair[0] > pair[1]));
    }
}
