use std::collections::BTreeMap;
use std::path::Path;

fn read_env_file(path: &Path, values: &mut BTreeMap<String, String>) {
    let Ok(text) = std::fs::read_to_string(path) else { return };
    println!("cargo:rerun-if-changed={}", path.display());
    for line in text.lines() {
        let line = line.trim();
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some((key, value)) = line.split_once('=') else { continue };
        let key = key.trim();
        if !key.starts_with("MAIN_VITE_") {
            continue;
        }
        let value = value.trim();
        let value = value
            .strip_prefix('"')
            .and_then(|rest| rest.strip_suffix('"'))
            .or_else(|| value.strip_prefix('\'').and_then(|rest| rest.strip_suffix('\'')))
            .unwrap_or(value);
        values.insert(key.to_string(), value.to_string());
    }
}

fn main() {
    let package = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let mut values = BTreeMap::new();
    for name in [".env", ".env.local", ".env.production", ".env.production.local"] {
        read_env_file(&package.join(name), &mut values);
    }
    for (key, value) in values {
        println!("cargo:rerun-if-env-changed={key}");
        if std::env::var_os(&key).is_none() {
            println!("cargo:rustc-env={key}={value}");
        }
    }
    for key in ["MAIN_VITE_GOOGLE_CLIENT_ID", "MAIN_VITE_GOOGLE_CLIENT_SECRET", "MAIN_VITE_MICROSOFT_CLIENT_ID"] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    tauri_build::build()
}
