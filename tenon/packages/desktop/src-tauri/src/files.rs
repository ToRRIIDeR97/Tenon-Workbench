use crate::platform::is_unc_path;
use crate::translations::tp;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

pub const MAX_ATTACHMENT_BYTES: u64 = 20 * 1024 * 1024;

const WINDOWS_LAUNCHERS: &[&str] = &[
    ".lnk", ".hta", ".msi", ".msp", ".scr", ".url", ".appref-ms", ".reg", ".pif", ".cpl", ".chm", ".application",
    ".appinstaller", ".msix", ".settingcontent-ms", ".rdp", ".scf", ".theme", ".themepack", ".library-ms",
    ".search-ms", ".inf", ".sct", ".wsc", ".xll", ".diagcab", ".searchconnector-ms", ".desktopthemepackfile", ".msu",
    ".appx", ".appxbundle", ".msixbundle",
];
const WINDOWS_DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.PS1";
const MAC_LAUNCHERS: &[&str] = &[
    ".app", ".command", ".terminal", ".workflow", ".tool", ".pkg", ".mpkg", ".scpt", ".scptd", ".fileloc", ".webloc",
    ".inetloc", ".mobileconfig", ".dmg", ".vncloc", ".rdp",
];
const ANY_PLATFORM_LAUNCHERS: &[&str] = &[".jar"];
const MAC_FILE_LAUNCHERS: &[&str] = &[".py"];

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum LocalAction {
    Open,
    Reveal,
}

fn extension_of(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    match base.rfind('.') {
        Some(index) if index > 0 => base[index..].to_lowercase(),
        _ => String::new(),
    }
}

pub fn local_file_action(file: &str, is_directory: bool, mode: u32, platform: &str, pathext: Option<&str>) -> LocalAction {
    if platform == "win32" {
        let name = file.rsplit(['/', '\\']).next().unwrap_or(file);
        if name.contains(':') {
            return LocalAction::Reveal;
        }
        let extension = extension_of(name);
        let executable: Vec<String> = format!("{WINDOWS_DEFAULT_PATHEXT};{}", pathext.unwrap_or(""))
            .split(';')
            .map(|item| item.trim().to_lowercase())
            .filter(|item| !item.is_empty())
            .collect();
        let launcher = executable.contains(&extension)
            || WINDOWS_LAUNCHERS.contains(&extension.as_str())
            || ANY_PLATFORM_LAUNCHERS.contains(&extension.as_str());
        return if launcher { LocalAction::Reveal } else { LocalAction::Open };
    }
    let extension = extension_of(file);
    if platform == "darwin" && MAC_LAUNCHERS.contains(&extension.as_str()) {
        return LocalAction::Reveal;
    }
    if is_directory {
        return LocalAction::Open;
    }
    if ANY_PLATFORM_LAUNCHERS.contains(&extension.as_str())
        || (platform == "darwin" && MAC_FILE_LAUNCHERS.contains(&extension.as_str()))
    {
        return LocalAction::Reveal;
    }
    if mode & 0o111 != 0 {
        LocalAction::Reveal
    } else {
        LocalAction::Open
    }
}

fn file_mode(meta: &std::fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode()
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        0o644
    }
}

pub fn action_for(path: &Path) -> LocalAction {
    let pathext = std::env::var("PATHEXT").ok();
    let platform = crate::identity::platform();
    let (Ok(meta), Ok(real)) = (std::fs::metadata(path), std::fs::canonicalize(path)) else {
        return LocalAction::Reveal;
    };
    let mode = file_mode(&meta);
    let check = |candidate: &Path| {
        local_file_action(&candidate.to_string_lossy(), meta.is_dir(), mode, platform, pathext.as_deref())
    };
    if check(path) == LocalAction::Reveal || check(&real) == LocalAction::Reveal {
        LocalAction::Reveal
    } else {
        LocalAction::Open
    }
}

pub fn open_or_reveal(path: &Path) {
    let result = match action_for(path) {
        LocalAction::Reveal => crate::platform::reveal(path),
        LocalAction::Open => crate::platform::open_path(path),
    };
    if let Err(error) = result {
        crate::logging::write(
            "window",
            "failed to open local file",
            serde_json::json!({ "path": path, "error": error }),
            crate::logging::Level::Error,
        );
    }
}

pub fn is_open_with_app(app: &str, platform: &str) -> bool {
    let apps: &[&str] = match platform {
        "darwin" => &[
            "Visual Studio Code", "Cursor", "Zed", "TextMate", "Antigravity", "Terminal", "iTerm", "Ghostty", "Warp",
            "Xcode", "Android Studio", "Sublime Text",
        ],
        "win32" => &["code", "cursor", "zed", "powershell", "Sublime Text"],
        "linux" => &["code", "cursor", "zed", "Sublime Text"],
        _ => &[],
    };
    apps.contains(&app)
}

pub struct Launch {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
}

pub fn open_with_launch(
    app: &str,
    folder: &str,
    executable: &str,
    platform: &str,
    system_root: Option<&str>,
) -> Result<Launch, String> {
    if platform == "darwin" {
        return Ok(Launch { command: "open".into(), args: vec!["-a".into(), app.into(), folder.into()], cwd: None });
    }
    if platform == "win32" && app == "powershell" {
        let root = system_root.filter(|root| is_windows_absolute(root)).ok_or("SystemRoot is not set")?;
        return Ok(Launch {
            command: format!("{}\\System32\\cmd.exe", root.trim_end_matches(['\\', '/'])),
            args: vec!["/d".into(), "/c".into(), "start".into(), "".into(), executable.into(), "-NoExit".into()],
            cwd: Some(folder.into()),
        });
    }
    Ok(Launch { command: executable.into(), args: vec![folder.into()], cwd: None })
}

fn is_windows_absolute(value: &str) -> bool {
    let bytes = value.as_bytes();
    (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/'))
        || is_unc_path(value)
}

pub async fn check_app_exists(app: &str) -> bool {
    if !cfg!(target_os = "macos") {
        return true;
    }
    let mut locations = vec![format!("/Applications/{app}.app"), format!("/System/Applications/{app}.app")];
    if let Ok(home) = std::env::var("HOME") {
        locations.push(format!("{home}/Applications/{app}.app"));
    }
    locations.iter().any(|location| Path::new(location).exists()) || crate::platform::which(app).is_some()
}

pub async fn resolve_app_path(app: &str) -> Option<String> {
    if cfg!(target_os = "macos") {
        return Some(app.to_string());
    }
    if cfg!(windows) {
        return resolve_windows_app_path(app).await;
    }
    crate::platform::which(app).map(|path| path.to_string_lossy().to_string())
}

async fn resolve_windows_app_path(app: &str) -> Option<String> {
    let mut command = tokio::process::Command::new("where");
    command.arg(app);
    crate::platform::hide_console(&mut command);
    let output = command.output().await.ok().filter(|output| output.status.success())?;
    let paths: Vec<String> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect();
    let has_ext = |path: &str, ext: &str| extension_of(path) == format!(".{ext}");
    if let Some(exe) = paths.iter().find(|path| has_ext(path, "exe")) {
        return Some(exe.clone());
    }
    for path in &paths {
        if has_ext(path, "cmd") || has_ext(path, "bat") {
            if let Some(resolved) = resolve_cmd(Path::new(path)) {
                return Some(resolved);
            }
        }
        if extension_of(path).is_empty() {
            for suffix in ["cmd", "bat"] {
                let candidate = format!("{path}.{suffix}");
                if Path::new(&candidate).exists() {
                    if let Some(resolved) = resolve_cmd(Path::new(&candidate)) {
                        return Some(resolved);
                    }
                }
            }
        }
    }
    let key = alnum_lower(app);
    if key.is_empty() {
        return None;
    }
    for path in &paths {
        let first = Path::new(path).parent().map(Path::to_path_buf);
        let second = first.as_ref().and_then(|dir| dir.parent().map(Path::to_path_buf));
        let third = second.as_ref().and_then(|dir| dir.parent().map(Path::to_path_buf));
        for dir in [first, second, third].into_iter().flatten() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if !has_ext(&name, "exe") {
                    continue;
                }
                if alnum_lower(&name[..name.len() - 4]) == key {
                    return Some(entry.path().to_string_lossy().to_string());
                }
            }
        }
    }
    None
}

fn alnum_lower(value: &str) -> String {
    value.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect()
}

fn resolve_cmd(path: &Path) -> Option<String> {
    let content = std::fs::read_to_string(path).ok()?;
    for token in content.split('"').map(str::trim) {
        let lower = token.to_lowercase();
        if !lower.contains(".exe") {
            continue;
        }
        if let Some(index) = lower.find("%~dp0") {
            let base = path.parent().map(Path::to_path_buf).unwrap_or_default();
            let resolved = token[index + 5..].replace('/', "\\").split('\\').filter(|part| !part.is_empty() && *part != ".").fold(
                base,
                |current, part| if part == ".." { current.parent().map(Path::to_path_buf).unwrap_or(current) } else { current.join(part) },
            );
            if resolved.exists() {
                return Some(resolved.to_string_lossy().to_string());
            }
        }
        if Path::new(token).exists() {
            return Some(token.to_string());
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeepLinkKind {
    OpenProject,
    NewSession,
}

#[derive(Debug, Clone)]
pub struct DeepLink {
    pub kind: DeepLinkKind,
    pub directory: String,
    pub url: String,
}

const PROMPT_LIMIT: usize = 16_000;

pub fn parse_deep_link(value: &str, scheme: &str, is_directory: impl Fn(&str) -> bool) -> Option<DeepLink> {
    let url = url::Url::parse(value).ok()?;
    if url.scheme() != scheme {
        return None;
    }
    let host = url.host_str()?;
    if host != "open-project" && host != "new-session" {
        return None;
    }
    let query: HashMap<String, String> = url.query_pairs().map(|(key, value)| (key.into_owned(), value.into_owned())).collect();
    let directory = query.get("directory").filter(|directory| !directory.is_empty())?.clone();
    if !is_local_directory(&directory, &is_directory) {
        return None;
    }
    if host == "open-project" {
        let url = deep_link_url(scheme, "open-project", &[("directory", &directory)]);
        return Some(DeepLink { kind: DeepLinkKind::OpenProject, directory, url });
    }
    let prompt: Option<String> =
        query.get("prompt").map(|prompt| prompt.chars().take(PROMPT_LIMIT).collect::<String>()).filter(|prompt| !prompt.is_empty());
    let url = match &prompt {
        Some(prompt) => deep_link_url(scheme, "new-session", &[("directory", &directory), ("prompt", prompt)]),
        None => deep_link_url(scheme, "new-session", &[("directory", &directory)]),
    };
    Some(DeepLink { kind: DeepLinkKind::NewSession, directory, url })
}

fn is_local_directory(directory: &str, is_directory: &impl Fn(&str) -> bool) -> bool {
    if is_unc_path(directory) || directory.to_lowercase().starts_with("file:") {
        return false;
    }
    if !Path::new(directory).is_absolute() {
        return false;
    }
    if directory.split(['/', '\\']).any(|part| part == "..") {
        return false;
    }
    is_directory(directory)
}

pub fn deep_link_url(scheme: &str, host: &str, params: &[(&str, &str)]) -> String {
    let query = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(params.iter().copied()).finish();
    format!("{scheme}://{host}?{query}")
}

pub struct DeepLinkQueue {
    pending: Mutex<Vec<String>>,
    listening: Mutex<HashSet<String>>,
}

impl DeepLinkQueue {
    pub fn new() -> Self {
        Self { pending: Mutex::new(Vec::new()), listening: Mutex::new(HashSet::new()) }
    }

    pub fn emit(&self, urls: Vec<String>, target: Option<(&str, &dyn Fn(Vec<String>))>) {
        if urls.is_empty() {
            return;
        }
        if let Some((id, send)) = target {
            if self.listening.lock().expect("deep link lock").contains(id) {
                return send(urls);
            }
        }
        self.pending.lock().expect("deep link lock").extend(urls);
    }

    pub fn consume(&self, id: &str) -> Vec<String> {
        self.listening.lock().expect("deep link lock").insert(id.to_string());
        std::mem::take(&mut *self.pending.lock().expect("deep link lock"))
    }

    pub fn forget(&self, id: &str) {
        self.listening.lock().expect("deep link lock").remove(id);
    }
}

pub struct PickedFiles {
    selections: Mutex<HashMap<String, Selection>>,
}

struct Selection {
    sender: String,
    paths: HashSet<String>,
    remaining: u64,
}

impl PickedFiles {
    pub fn new() -> Self {
        Self { selections: Mutex::new(HashMap::new()) }
    }

    pub fn add(&self, sender: &str, paths: Vec<String>) -> String {
        let token = uuid::Uuid::new_v4().to_string();
        self.selections.lock().expect("picker lock").insert(
            token.clone(),
            Selection { sender: sender.to_string(), paths: paths.into_iter().collect(), remaining: MAX_ATTACHMENT_BYTES },
        );
        token
    }

    pub fn read(&self, sender: &str, token: &str, path: &str) -> Result<Vec<u8>, String> {
        let remaining = {
            let mut selections = self.selections.lock().expect("picker lock");
            let selection = selections.get_mut(token).filter(|selection| selection.sender == sender);
            match selection {
                Some(selection) if selection.paths.contains(path) => {
                    selection.paths.remove(path);
                    selection.remaining
                }
                _ => return Err(crate::translations::t("desktop.picker.error.notSelected")),
            }
        };
        let bytes = read_attachment(Path::new(path), remaining)?;
        let mut selections = self.selections.lock().expect("picker lock");
        if let Some(selection) = selections.get_mut(token) {
            selection.remaining = selection.remaining.saturating_sub(bytes.len() as u64);
            if selection.paths.is_empty() {
                selections.remove(token);
            }
        }
        Ok(bytes)
    }

    pub fn release(&self, sender: &str, token: &str) {
        let mut selections = self.selections.lock().expect("picker lock");
        if selections.get(token).is_some_and(|selection| selection.sender == sender) {
            selections.remove(token);
        }
    }
}

pub fn plan_attachments(sizes: &[u64]) -> Vec<bool> {
    let mut remaining = MAX_ATTACHMENT_BYTES;
    sizes
        .iter()
        .map(|&size| {
            let inline = size <= remaining;
            if inline {
                remaining -= size;
            }
            inline
        })
        .collect()
}

pub fn read_attachment(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let meta = std::fs::metadata(path).map_err(|error| error.to_string())?;
    if meta.len() > max_bytes {
        return Err(tp(
            "desktop.picker.error.sizeLimit",
            &[("limit", (MAX_ATTACHMENT_BYTES / 1024 / 1024).to_string())],
        ));
    }
    std::fs::read(path).map_err(|error| error.to_string())
}

pub fn validate_session_export(filename: &str, json: &str) -> Result<(), String> {
    let valid_name = filename.len() <= 245
        && filename.ends_with(".json")
        && {
            let stem = &filename[..filename.len() - 5];
            (1..=240).contains(&stem.len()) && stem.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        };
    if !valid_name || json.len() > 32 * 1024 * 1024 || serde_json::from_str::<serde_json::Value>(json).is_err() {
        return Err("Invalid session export".to_string());
    }
    Ok(())
}

const IGNORABLE: &[&str] = &[".ds_store", "desktop.ini", "thumbs.db"];

pub fn vault_folder(chosen: Option<&str>, documents: &Path) -> PathBuf {
    match chosen.map(str::trim).filter(|value| !value.is_empty() && Path::new(value).is_absolute()) {
        Some(value) => normalize(Path::new(value)),
        None => documents.join("Tenon"),
    }
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn fold(path: &Path) -> PathBuf {
    let normal = normalize(path);
    if cfg!(windows) {
        PathBuf::from(normal.to_string_lossy().to_lowercase())
    } else {
        normal
    }
}

pub fn within(child: &Path, parent: &Path) -> bool {
    fold(child).starts_with(fold(parent))
}

pub fn inside_code_folder(folder: &Path, home: &Path) -> bool {
    let stop = normalize(home);
    let mut current = normalize(folder);
    loop {
        if current == stop {
            return false;
        }
        if current.join(".git").exists() || current.join(".tenon").join("workspace.json").exists() {
            return true;
        }
        match current.parent() {
            Some(parent) if parent != current => current = parent.to_path_buf(),
            _ => return false,
        }
    }
}

pub enum VaultMove {
    Moved { previous: Option<PathBuf> },
    Failed(&'static str),
}

fn entries(folder: &Path) -> Vec<String> {
    std::fs::read_dir(folder)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().to_string())
                .filter(|name| !IGNORABLE.contains(&name.to_lowercase().as_str()))
                .collect()
        })
        .unwrap_or_default()
}

fn is_vault(folder: &Path, names: &[String]) -> bool {
    names.iter().filter(|name| !name.starts_with('.')).any(|name| folder.join(name).join("workspace.json").is_file())
}

pub fn move_vault(from: &Path, to: &Path) -> VaultMove {
    if within(to, from) && within(from, to) {
        return VaultMove::Moved { previous: None };
    }
    if within(to, from) || within(from, to) {
        return VaultMove::Failed("nested");
    }
    let target = entries(to);
    if is_vault(to, &target) {
        return VaultMove::Moved { previous: None };
    }
    if !target.is_empty() {
        return VaultMove::Failed("not_empty");
    }
    let source = entries(from);
    if !is_vault(from, &source) {
        return VaultMove::Moved { previous: None };
    }
    let copied = source.iter().all(|name| copy_recursive(&from.join(name), &to.join(name)).is_ok())
        && same_files(from, to, &source);
    if copied {
        return VaultMove::Moved { previous: Some(from.to_path_buf()) };
    }
    for name in &source {
        let path = to.join(name);
        let _ = if path.is_dir() { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
    }
    VaultMove::Failed("copy_failed")
}

fn copy_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    if to.exists() {
        return Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "exists"));
    }
    if from.is_dir() {
        std::fs::create_dir_all(to)?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &to.join(entry.file_name()))?;
        }
        return Ok(());
    }
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::copy(from, to).map(|_| ())
}

fn same_files(from: &Path, to: &Path, copied: &[String]) -> bool {
    let mut stack: Vec<PathBuf> = copied.iter().map(|name| from.join(name)).collect();
    while let Some(path) = stack.pop() {
        if path.is_dir() {
            if let Ok(children) = std::fs::read_dir(&path) {
                stack.extend(children.flatten().map(|entry| entry.path()));
            }
            continue;
        }
        let Ok(relative) = path.strip_prefix(from) else { return false };
        match (std::fs::read(&path), std::fs::read(to.join(relative))) {
            (Ok(left), Ok(right)) if left == right => {}
            _ => return false,
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reveals_launchers_instead_of_opening_them() {
        assert_eq!(local_file_action("C:\\a\\setup.exe", false, 0, "win32", None), LocalAction::Reveal);
        assert_eq!(local_file_action("C:\\a\\notes.txt", false, 0, "win32", None), LocalAction::Open);
        assert_eq!(local_file_action("C:\\a\\x.foo", false, 0, "win32", Some(".FOO")), LocalAction::Reveal);
        assert_eq!(local_file_action("C:\\a\\b.txt:stream", false, 0, "win32", None), LocalAction::Reveal);
        assert_eq!(local_file_action("/Applications/X.app", true, 0o755, "darwin", None), LocalAction::Reveal);
        assert_eq!(local_file_action("/tmp/run.py", false, 0o644, "darwin", None), LocalAction::Reveal);
        assert_eq!(local_file_action("/tmp/run.py", false, 0o644, "linux", None), LocalAction::Open);
        assert_eq!(local_file_action("/tmp/tool", false, 0o755, "linux", None), LocalAction::Reveal);
        assert_eq!(local_file_action("/tmp/dir", true, 0o755, "linux", None), LocalAction::Open);
        assert_eq!(local_file_action("/tmp/a.jar", false, 0o644, "linux", None), LocalAction::Reveal);
    }

    #[test]
    fn launches_powershell_through_cmd_start() {
        let launch = open_with_launch("powershell", "C:\\p", "C:\\ps.exe", "win32", Some("C:\\Windows")).unwrap();
        assert_eq!(launch.command, "C:\\Windows\\System32\\cmd.exe");
        assert_eq!(launch.args, vec!["/d", "/c", "start", "", "C:\\ps.exe", "-NoExit"]);
        assert!(open_with_launch("powershell", "C:\\p", "x", "win32", None).is_err());
        assert_eq!(open_with_launch("Zed", "/p", "zed", "darwin", None).unwrap().args, vec!["-a", "Zed", "/p"]);
    }

    #[cfg(unix)]
    #[test]
    fn parses_only_safe_deep_links() {
        let yes = |_: &str| true;
        let link = parse_deep_link("tenon://new-session?directory=%2Ftmp&prompt=hi&extra=1", "tenon", yes).unwrap();
        assert_eq!(link.kind, DeepLinkKind::NewSession);
        assert_eq!(link.url, "tenon://new-session?directory=%2Ftmp&prompt=hi");
        assert!(parse_deep_link("tenon://open-project?directory=relative", "tenon", yes).is_none());
        assert!(parse_deep_link("tenon://open-project?directory=%2Ftmp%2F..%2Fetc", "tenon", yes).is_none());
        assert!(parse_deep_link("other://open-project?directory=%2Ftmp", "tenon", yes).is_none());
        assert!(parse_deep_link("tenon://run?directory=%2Ftmp", "tenon", yes).is_none());
        assert!(parse_deep_link("tenon://open-project?directory=%2Ftmp", "tenon", |_| false).is_none());
    }

    #[test]
    fn queues_deep_links_until_a_window_listens() {
        let queue = DeepLinkQueue::new();
        let sent = Mutex::new(Vec::new());
        let send = |urls: Vec<String>| sent.lock().unwrap().extend(urls);
        queue.emit(vec!["a".into()], Some(("w", &send)));
        assert_eq!(queue.consume("w"), vec!["a"]);
        queue.emit(vec!["b".into()], Some(("w", &send)));
        assert_eq!(*sent.lock().unwrap(), vec!["b"]);
        queue.forget("w");
        queue.emit(vec!["c".into()], Some(("w", &send)));
        assert_eq!(queue.consume("x"), vec!["c"]);
    }

    #[test]
    fn plans_inline_attachments_within_budget() {
        let mb = 1024 * 1024;
        assert_eq!(plan_attachments(&[15 * mb, 10 * mb, 5 * mb]), vec![true, false, true]);
    }

    #[test]
    fn validates_session_exports() {
        assert!(validate_session_export("session_1.json", "{}").is_ok());
        assert!(validate_session_export("../x.json", "{}").is_err());
        assert!(validate_session_export("a.json", "{").is_err());
    }

    #[test]
    fn reads_picked_files_once_per_sender() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.txt");
        std::fs::write(&file, "hi").unwrap();
        let path = file.to_string_lossy().to_string();
        let picked = PickedFiles::new();
        let token = picked.add("w1", vec![path.clone()]);
        assert!(picked.read("w2", &token, &path).is_err());
        assert_eq!(picked.read("w1", &token, &path).unwrap(), b"hi");
        assert!(picked.read("w1", &token, &path).is_err());
    }

    #[test]
    fn moves_a_vault_and_refuses_non_empty_targets() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("old");
        let to = dir.path().join("new");
        std::fs::create_dir_all(from.join("vault-a")).unwrap();
        std::fs::write(from.join("vault-a").join("workspace.json"), "{}").unwrap();
        std::fs::create_dir_all(&to).unwrap();
        assert!(matches!(move_vault(&from, &to), VaultMove::Moved { previous: Some(_) }));
        assert!(to.join("vault-a").join("workspace.json").exists());
        let busy = dir.path().join("busy");
        std::fs::create_dir_all(&busy).unwrap();
        std::fs::write(busy.join("other.txt"), "x").unwrap();
        assert!(matches!(move_vault(&from, &busy), VaultMove::Failed("not_empty")));
        assert!(matches!(move_vault(&from, &from.join("inner")), VaultMove::Failed("nested")));
    }

    #[test]
    fn defaults_the_vault_to_documents() {
        let documents = Path::new("/home/a/Documents");
        assert_eq!(vault_folder(None, documents), documents.join("Tenon"));
        assert_eq!(vault_folder(Some("relative"), documents), documents.join("Tenon"));
        #[cfg(unix)]
        assert_eq!(vault_folder(Some(" /data/v/../vault "), documents), PathBuf::from("/data/vault"));
    }
}
