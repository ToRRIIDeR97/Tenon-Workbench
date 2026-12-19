use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const TIMEOUT: Duration = Duration::from_secs(5);
const ENV_CACHE_FILE: &str = "tenon-env-cache.json";

pub type Env = BTreeMap<String, String>;

pub fn resolve_user_shell(env_shell: Option<&str>, login_shell: Option<&str>) -> String {
    let login = login_shell.filter(|shell| !shell.is_empty() && *shell != "unknown");
    env_shell.filter(|shell| !shell.is_empty()).or(login).unwrap_or("/bin/sh").to_string()
}

#[cfg(unix)]
fn login_shell() -> Option<String> {
    unsafe {
        let entry = libc::getpwuid(libc::getuid());
        if entry.is_null() || (*entry).pw_shell.is_null() {
            return None;
        }
        std::ffi::CStr::from_ptr((*entry).pw_shell).to_str().ok().map(str::to_string)
    }
}

#[cfg(not(unix))]
fn login_shell() -> Option<String> {
    None
}

pub fn user_shell() -> String {
    resolve_user_shell(std::env::var("SHELL").ok().as_deref(), login_shell().as_deref())
}

pub fn parse_shell_env(out: &[u8]) -> Env {
    String::from_utf8_lossy(out)
        .split('\0')
        .filter_map(|line| {
            let index = line.find('=')?;
            (index > 0).then(|| (line[..index].to_string(), line[index + 1..].to_string()))
        })
        .collect()
}

pub fn is_nushell(shell: &str) -> bool {
    let name = Path::new(shell).file_name().map(|name| name.to_string_lossy().to_lowercase()).unwrap_or_default();
    let raw = shell.to_lowercase();
    name == "nu" || name == "nu.exe" || raw.ends_with("\\nu.exe")
}

enum Probe {
    Loaded(Env),
    Timeout,
    Unavailable,
}

async fn probe(shell: &str, mode: &str) -> Probe {
    let mut command = Command::new(shell);
    command.args([mode, "-c", "env -0"]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    crate::platform::hide_console(&mut command);
    let Ok(mut child) = command.kill_on_drop(true).spawn() else {
        return Probe::Unavailable;
    };
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut out = Vec::new();
    let read = async {
        let _ = stdout.read_to_end(&mut out).await;
        child.wait().await
    };
    match tokio::time::timeout(TIMEOUT, read).await {
        Err(_) => Probe::Timeout,
        Ok(Ok(status)) if status.success() => {
            let env = parse_shell_env(&out);
            if env.is_empty() {
                Probe::Unavailable
            } else {
                Probe::Loaded(env)
            }
        }
        Ok(_) => Probe::Unavailable,
    }
}

pub async fn load_shell_env(shell: &str, log: impl Fn(String)) -> Option<Env> {
    if is_nushell(shell) {
        log(format!("[server] Skipping shell env probe for nushell: {shell}"));
        return None;
    }
    match probe(shell, "-il").await {
        Probe::Loaded(env) => {
            log(format!("[server] Loaded shell environment with -il ({} vars)", env.len()));
            return Some(env);
        }
        Probe::Timeout => log(format!("[server] Interactive shell env probe timed out: {shell}")),
        Probe::Unavailable => {}
    }
    if let Probe::Loaded(env) = probe(shell, "-l").await {
        log(format!("[server] Loaded shell environment with -l ({} vars)", env.len()));
        return Some(env);
    }
    log(format!("[server] Falling back to app environment: {shell}"));
    None
}

pub fn fallback_path(path: &str, home: &str) -> String {
    let mut entries: Vec<String> = path.split(':').filter(|entry| !entry.is_empty()).map(str::to_string).collect();
    let extra = [
        "/opt/homebrew/bin".to_string(),
        "/usr/local/bin".to_string(),
        format!("{home}/.local/bin"),
        format!("{home}/.bun/bin"),
        format!("{home}/.opencode/bin"),
    ];
    for dir in extra {
        if !entries.contains(&dir) {
            entries.push(dir);
        }
    }
    entries.join(":")
}

pub fn windows_path(path: &str, registry: &[String], env: &dyn Fn(&str) -> Option<String>) -> String {
    let expand = |value: &str| -> String {
        let mut out = String::new();
        let mut rest = value;
        while let Some(start) = rest.find('%') {
            out.push_str(&rest[..start]);
            let after = &rest[start + 1..];
            match after.find('%') {
                Some(end) if end > 0 => {
                    let name = &after[..end];
                    out.push_str(&env(name).unwrap_or_else(|| format!("%{name}%")));
                    rest = &after[end + 1..];
                }
                _ => {
                    out.push('%');
                    rest = after;
                }
            }
        }
        out.push_str(rest);
        out
    };
    let normalise = |entry: &str| entry.trim().trim_end_matches(['\\', '/']).to_lowercase();
    let entries: Vec<String> = path.split(';').filter(|entry| !entry.is_empty()).map(str::to_string).collect();
    let mut seen: HashSet<String> = entries.iter().map(|entry| normalise(entry)).collect();
    let var = |name: &str| env(name).unwrap_or_else(|| "undefined".to_string());
    let home = env("USERPROFILE").unwrap_or_default();
    let mut extra: Vec<String> = registry.iter().flat_map(|value| value.split(';').map(expand)).collect();
    extra.extend([
        format!("{}\\npm", var("APPDATA")),
        format!("{}\\pnpm", var("LOCALAPPDATA")),
        format!("{home}\\.bun\\bin"),
        format!("{home}\\scoop\\shims"),
        format!("{}\\Microsoft\\WinGet\\Links", var("LOCALAPPDATA")),
        format!("{home}\\.local\\bin"),
        format!("{home}\\.opencode\\bin"),
        format!("{}\\agy\\bin", var("LOCALAPPDATA")),
    ]);
    let mut out = entries;
    for entry in extra {
        let key = normalise(&entry);
        if key.is_empty() || key.starts_with('\\') || key.contains("undefined") || key.contains('%') || seen.contains(&key) {
            continue;
        }
        seen.insert(key);
        out.push(entry.trim().to_string());
    }
    out.join(";")
}

pub async fn read_registry_paths() -> Vec<String> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let mut values = Vec::new();
    for key in ["HKCU\\Environment", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"] {
        let mut command = Command::new("reg");
        command.args(["query", key, "/v", "Path"]);
        crate::platform::hide_console(&mut command);
        let Ok(Ok(output)) = tokio::time::timeout(TIMEOUT, command.output()).await else { continue };
        let text = String::from_utf8_lossy(&output.stdout);
        let value = text.lines().find_map(|line| {
            let trimmed = line.trim_start();
            let rest = trimmed.strip_prefix("Path").or_else(|| trimmed.strip_prefix("PATH"))?;
            let rest = rest.trim_start();
            let rest = rest.strip_prefix("REG_EXPAND_SZ").or_else(|| rest.strip_prefix("REG_SZ"))?;
            Some(rest.trim().to_string())
        });
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            values.push(value);
        }
    }
    values
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnvCache {
    version: u32,
    platform: String,
    shell: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    shell_env: Option<Env>,
    #[serde(skip_serializing_if = "Option::is_none")]
    registry_paths: Option<Vec<String>>,
}

pub struct StartupEnv {
    pub shell_env: Option<Env>,
    pub registry_paths: Vec<String>,
}

async fn refresh(user_data: &Path, shell: Option<&str>, log: &(impl Fn(String) + Sync)) -> StartupEnv {
    let shell_env = match shell {
        Some(shell) => load_shell_env(shell, log).await,
        None => None,
    };
    let registry_paths = read_registry_paths().await;
    let cache = EnvCache {
        version: 1,
        platform: crate::identity::platform().to_string(),
        shell: shell.map(str::to_string),
        shell_env: shell_env.clone(),
        registry_paths: (!registry_paths.is_empty()).then(|| registry_paths.clone()),
    };
    if let Ok(text) = serde_json::to_string(&cache) {
        let _ = crate::platform::write_private(&user_data.join(ENV_CACHE_FILE), text.as_bytes());
    }
    StartupEnv { shell_env, registry_paths }
}

pub async fn load_cached_startup_env(
    user_data: std::path::PathBuf,
    shell: Option<String>,
    log: impl Fn(String) + Send + Sync + 'static,
    on_refresh: impl FnOnce(StartupEnv) + Send + 'static,
) -> StartupEnv {
    let cached = std::fs::read_to_string(user_data.join(ENV_CACHE_FILE))
        .ok()
        .and_then(|raw| serde_json::from_str::<EnvCache>(&raw).ok())
        .filter(|cache| cache.version == 1 && cache.platform == crate::identity::platform() && cache.shell == shell);
    match cached {
        Some(cache) => {
            tauri::async_runtime::spawn(async move {
                let fresh = refresh(&user_data, shell.as_deref(), &log).await;
                on_refresh(fresh);
            });
            StartupEnv { shell_env: cache.shell_env, registry_paths: cache.registry_paths.unwrap_or_default() }
        }
        None => refresh(&user_data, shell.as_deref(), &log).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_null_separated_env_output() {
        let env = parse_shell_env(b"A=1\0B=x=y\0=bad\0\0");
        assert_eq!(env.get("A").map(String::as_str), Some("1"));
        assert_eq!(env.get("B").map(String::as_str), Some("x=y"));
        assert_eq!(env.len(), 2);
    }

    #[test]
    fn resolves_shell_and_detects_nushell() {
        assert_eq!(resolve_user_shell(None, Some("unknown")), "/bin/sh");
        assert_eq!(resolve_user_shell(Some("/bin/zsh"), Some("/bin/bash")), "/bin/zsh");
        assert!(is_nushell("/usr/bin/nu"));
        assert!(is_nushell("C:\\Tools\\nu.exe"));
    }

    #[test]
    fn appends_fallback_dirs_once() {
        assert_eq!(
            fallback_path("/usr/bin:/usr/local/bin", "/h"),
            "/usr/bin:/usr/local/bin:/opt/homebrew/bin:/h/.local/bin:/h/.bun/bin:/h/.opencode/bin"
        );
    }

    #[test]
    fn expands_registry_paths_and_skips_unknown_vars() {
        let env = |name: &str| match name {
            "USERPROFILE" => Some("C:\\Users\\a".to_string()),
            "APPDATA" => Some("C:\\Users\\a\\AppData\\Roaming".to_string()),
            "TOOLS" => Some("D:\\tools".to_string()),
            _ => None,
        };
        let out = windows_path("C:\\Windows", &["%TOOLS%\\bin;%NOPE%\\x".to_string()], &env);
        assert!(out.starts_with("C:\\Windows;D:\\tools\\bin;C:\\Users\\a\\AppData\\Roaming\\npm"));
        assert!(!out.contains("NOPE"));
        assert!(!out.contains("pnpm"));
    }
}
