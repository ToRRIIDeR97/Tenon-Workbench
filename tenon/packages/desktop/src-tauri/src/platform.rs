use std::path::{Path, PathBuf};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn hide_console(command: &mut tokio::process::Command) {
    #[cfg(windows)]
    {
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

pub fn hide_console_std(command: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

pub fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, bytes)?;
    owner_only(path);
    Ok(())
}

pub fn owner_only(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.exists() {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

pub fn reveal(path: &Path) -> Result<(), String> {
    tauri_plugin_opener::reveal_item_in_dir(path).map_err(|error| error.to_string())
}

pub fn open_path(path: &Path) -> Result<(), String> {
    tauri_plugin_opener::open_path(path, None::<&str>).map_err(|error| error.to_string())
}

pub fn open_url(url: &str) -> Result<(), String> {
    tauri_plugin_opener::open_url(url, None::<&str>).map_err(|error| error.to_string())
}

pub fn path_dirs() -> Vec<PathBuf> {
    std::env::var_os("PATH").map(|value| std::env::split_paths(&value).collect()).unwrap_or_default()
}

pub fn which(command: &str) -> Option<PathBuf> {
    let extensions: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
            .split(';')
            .filter(|ext| !ext.is_empty())
            .map(str::to_string)
            .collect()
    } else {
        Vec::new()
    };
    if Path::new(command).is_absolute() {
        return Path::new(command).is_file().then(|| PathBuf::from(command));
    }
    path_dirs().into_iter().find_map(|dir| {
        let plain = dir.join(command);
        if is_executable(&plain) {
            return Some(plain);
        }
        extensions.iter().map(|ext| dir.join(format!("{command}{ext}"))).find(|candidate| candidate.is_file())
    })
}

fn is_executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).map(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0).unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

pub fn is_unc_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 2 && matches!(bytes[0], b'\\' | b'/') && matches!(bytes[1], b'\\' | b'/')
}

pub fn is_absolute_path(value: &str) -> bool {
    Path::new(value).is_absolute()
}

pub fn redact_url(value: &str) -> String {
    match url::Url::parse(value) {
        Ok(url) => match url.host_str() {
            Some(host) => {
                let port = url.port().map(|port| format!(":{port}")).unwrap_or_default();
                format!("{}//{host}{port}", url.scheme_with_colon())
            }
            None => url.scheme_with_colon(),
        },
        Err(_) => "<unparseable>".to_string(),
    }
}

trait SchemeWithColon {
    fn scheme_with_colon(&self) -> String;
}

impl SchemeWithColon for url::Url {
    fn scheme_with_colon(&self) -> String {
        format!("{}:", self.scheme())
    }
}

pub fn resolve_external_url(value: &str) -> Option<String> {
    let url = url::Url::parse(value).ok()?;
    matches!(url.scheme(), "http" | "https" | "mailto").then(|| url.to_string())
}

pub fn resolve_local_file_path(value: &str) -> Option<PathBuf> {
    let url = url::Url::parse(value).ok()?;
    if url.scheme() != "file" || url.host_str().is_some_and(|host| !host.is_empty()) {
        return None;
    }
    url.to_file_path().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_only_web_and_mail_urls_externally() {
        assert_eq!(resolve_external_url("https://a.b/c").as_deref(), Some("https://a.b/c"));
        assert_eq!(resolve_external_url("mailto:x@y.z").as_deref(), Some("mailto:x@y.z"));
        assert!(resolve_external_url("file:///etc/passwd").is_none());
        assert!(resolve_external_url("javascript:alert(1)").is_none());
    }

    #[test]
    fn redacts_urls_to_scheme_and_host() {
        assert_eq!(redact_url("https://user:pw@a.b/path?q=1"), "https://a.b");
        assert_eq!(redact_url("http://127.0.0.1:4096/x"), "http://127.0.0.1:4096");
        assert_eq!(redact_url("mailto:x@y.z"), "mailto:");
        assert_eq!(redact_url("not a url"), "<unparseable>");
    }

    #[test]
    fn detects_unc_paths() {
        assert!(is_unc_path("\\\\server\\share"));
        assert!(is_unc_path("//server/share"));
        assert!(!is_unc_path("/usr/bin"));
    }

    #[cfg(unix)]
    #[test]
    fn resolves_file_urls_without_hosts() {
        assert_eq!(resolve_local_file_path("file:///tmp/a%20b"), Some(PathBuf::from("/tmp/a b")));
        assert!(resolve_local_file_path("file://host/tmp/a").is_none());
    }
}
