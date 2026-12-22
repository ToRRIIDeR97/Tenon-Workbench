use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::sync::{Mutex, OnceLock};

const PREFIX: &str = "t1:";
const ACCOUNT: &str = "tenon-safe-storage";

fn cached() -> &'static Mutex<Option<[u8; 32]>> {
    static KEY: OnceLock<Mutex<Option<[u8; 32]>>> = OnceLock::new();
    KEY.get_or_init(Default::default)
}

fn entry() -> Option<keyring::Entry> {
    keyring::Entry::new(&crate::identity::identity().app_id, ACCOUNT).ok()
}

fn master_key() -> Option<[u8; 32]> {
    let mut guard = cached().lock().expect("secret lock");
    if let Some(key) = *guard {
        return Some(key);
    }
    let entry = entry()?;
    let key = match entry.get_password() {
        Ok(stored) => {
            let bytes = STANDARD.decode(stored).ok()?;
            <[u8; 32]>::try_from(bytes.as_slice()).ok()?
        }
        Err(keyring::Error::NoEntry) => {
            let key: [u8; 32] = rand::random();
            entry.set_password(&STANDARD.encode(key)).ok()?;
            let check = entry.get_password().ok()?;
            if STANDARD.decode(check).ok()? != key {
                return None;
            }
            key
        }
        Err(_) => return None,
    };
    *guard = Some(key);
    Some(key)
}

pub fn available() -> bool {
    master_key().is_some()
}

pub fn encrypt(value: &str) -> Result<String, String> {
    let key = master_key().ok_or("secure_storage_unavailable")?;
    seal(&key, value)
}

pub fn decrypt(value: &str) -> Result<String, String> {
    let key = master_key().ok_or("secure_storage_unavailable")?;
    open(&key, value)
}

fn seal(key: &[u8; 32], value: &str) -> Result<String, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|error| error.to_string())?;
    let nonce: [u8; 12] = rand::random();
    let sealed = cipher.encrypt(Nonce::from_slice(&nonce), value.as_bytes()).map_err(|error| error.to_string())?;
    let mut out = nonce.to_vec();
    out.extend(sealed);
    Ok(format!("{PREFIX}{}", STANDARD.encode(out)))
}

fn open(key: &[u8; 32], value: &str) -> Result<String, String> {
    let raw = value.strip_prefix(PREFIX).ok_or("secret_unreadable")?;
    let bytes = STANDARD.decode(raw).map_err(|_| "secret_unreadable")?;
    if bytes.len() < 13 {
        return Err("secret_unreadable".into());
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|error| error.to_string())?;
    let plain = cipher.decrypt(Nonce::from_slice(&bytes[..12]), &bytes[12..]).map_err(|_| "secret_unreadable")?;
    String::from_utf8(plain).map_err(|_| "secret_unreadable".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seals_and_opens_with_the_same_key() {
        let key = [7u8; 32];
        let sealed = seal(&key, "refresh-token").unwrap();
        assert!(sealed.starts_with(PREFIX));
        assert_eq!(open(&key, &sealed).unwrap(), "refresh-token");
        assert!(open(&[8u8; 32], &sealed).is_err());
        assert!(open(&key, "djEwAAAA").is_err());
    }
}
