use std::env;
use std::ffi::OsStr;
use std::path::Path;
use std::process::Stdio;

use tokio::process::{Child, ChildStdin, ChildStdout, Command};

const SERVER_CREDENTIALS: [&str; 10] = [
    "TENON_SERVER_PASSWORD",
    "TENON_SERVER_USERNAME",
    "OPENCODE_SERVER_PASSWORD",
    "OPENCODE_SERVER_USERNAME",
    "TENON_MAIL_URL",
    "TENON_MAIL_TOKEN",
    "TENON_BROWSER_URL",
    "TENON_BROWSER_TOKEN",
    "TENON_GOOGLE_CLIENT_ID",
    "TENON_GOOGLE_CLIENT_SECRET",
];

pub fn is_server_credential(name: &str) -> bool {
    SERVER_CREDENTIALS.contains(&name.to_uppercase().as_str())
}

#[cfg(unix)]
fn runs(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    let found = file.metadata();
    found.is_ok_and(|found| found.is_file() && found.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn runs(file: &Path) -> bool {
    file.is_file()
}

pub fn which(command: &str, extra_folder: &Path) -> Option<String> {
    let path = env::var_os("PATH").unwrap_or_default();
    which_on(command, &path, Some(extra_folder))
}

pub fn which_on(command: &str, path: &OsStr, extra_folder: Option<&Path>) -> Option<String> {
    if command.contains('/') || (cfg!(windows) && command.contains(['\\', ':'])) {
        return runs(Path::new(command)).then(|| command.to_owned());
    }
    let folders = env::split_paths(path).chain(extra_folder.map(Path::to_owned));
    let folders = folders.filter(|folder| !cfg!(windows) || folder.is_absolute());
    let extensions = env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    let mut names = Vec::new();
    if !cfg!(windows) || command.contains('.') {
        names.push(command.to_owned());
    }
    if cfg!(windows) {
        let extensions = extensions.split(';').filter(|part| !part.is_empty());
        names.extend(extensions.map(|extension| format!("{command}{extension}")));
    }
    let mut files = folders.flat_map(|folder| {
        names
            .iter()
            .map(move |name| folder.join(name))
            .collect::<Vec<_>>()
    });
    files
        .find(|file| runs(file))
        .map(|file| file.to_string_lossy().into_owned())
}

pub fn hide_window(command: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

pub fn command(program: &str, args: &[String], cwd: &str) -> Command {
    let mut command = std::process::Command::new(program);
    hide_window(&mut command);
    for (name, _) in env::vars_os() {
        if is_server_credential(&name.to_string_lossy()) {
            command.env_remove(name);
        }
    }
    command.args(args).current_dir(cwd).stdin(Stdio::null());
    let mut command = Command::from(command);
    command.kill_on_drop(true);
    command
}

#[cfg(windows)]
pub fn kill_tree(id: u32) {
    let mut command = std::process::Command::new("taskkill");
    command.args(["/pid", &id.to_string(), "/T", "/F"]);
    command.stdout(Stdio::null()).stderr(Stdio::null());
    hide_window(&mut command);
    let _ = command.status();
}

pub(crate) fn end(child: &mut Child) {
    #[cfg(windows)]
    if let Some(id) = child.id() {
        kill_tree(id);
    }
    #[cfg(unix)]
    if let Some(id) = child.id().and_then(|id| i32::try_from(id).ok()) {
        unsafe {
            libc::kill(id, libc::SIGTERM);
        }
        return;
    }
    let _ = child.start_kill();
}

#[cfg(unix)]
pub async fn end_descendants(id: u32) {
    let mut found = vec![id];
    let mut at = 0;
    while let Some(id) = found.get(at) {
        at += 1;
        let mut command = Command::new("pgrep");
        command.args(["-P", &id.to_string()]).stdin(Stdio::null());
        let Ok(listed) = command.output().await else {
            break;
        };
        let listed = String::from_utf8_lossy(&listed.stdout).into_owned();
        let listed = listed.lines().filter_map(|line| line.trim().parse().ok());
        let new: Vec<u32> = listed.filter(|id| !found.contains(id)).collect();
        found.extend(new);
    }
    for id in found.iter().skip(1) {
        if let Ok(id) = i32::try_from(*id) {
            unsafe {
                libc::kill(id, libc::SIGTERM);
            }
        }
    }
}

#[cfg(not(unix))]
pub async fn end_descendants(_id: u32) {}

#[derive(Debug)]
pub struct Running(Child);

impl Running {
    pub fn new(child: Child) -> Self {
        Self(child)
    }

    pub fn id(&self) -> Option<u32> {
        self.0.id()
    }

    pub fn pipes(&mut self) -> Option<(ChildStdout, ChildStdin)> {
        Some((self.0.stdout.take()?, self.0.stdin.take()?))
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        end(&mut self.0);
    }
}
