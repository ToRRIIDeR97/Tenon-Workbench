use std::env;
use std::path::{Path, PathBuf};

use tenon_engine::planner::store::windows_path;

const TERMINAL_ONLY: [&str; 2] = ["fish", "nu"];

pub struct Lookup<'a> {
    pub configured: Option<&'a str>,
    pub from_environment: Option<&'a str>,
    pub git_bash: Option<&'a str>,
    pub extra_folder: &'a Path,
}

pub fn name(shell: &str) -> String {
    let path = windows_path(shell);
    let path = Path::new(&path);
    let name = if cfg!(windows) {
        path.file_stem()
    } else {
        path.file_name()
    };
    name.unwrap_or_default().to_string_lossy().to_lowercase()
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

fn text(path: PathBuf) -> String {
    path.to_string_lossy().into_owned()
}

impl Lookup<'_> {
    fn which(&self, command: &str) -> Option<String> {
        if command.contains('/') || (cfg!(windows) && command.contains(['\\', ':'])) {
            return runs(Path::new(command)).then(|| command.to_owned());
        }
        let path = env::var_os("PATH").unwrap_or_default();
        let folders = env::split_paths(&path).chain([self.extra_folder.to_owned()]);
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
        files.find(|file| runs(file)).map(text)
    }

    fn git_bash(&self) -> Option<String> {
        if let Some(file) = self.git_bash.filter(|file| !file.is_empty()) {
            return Some(file.to_owned());
        }
        let git = PathBuf::from(self.which("git")?);
        let file = git.parent()?.parent()?.join("bin").join("bash.exe");
        file.is_file().then(|| text(file))
    }

    fn full(&self, file: &str) -> String {
        if !cfg!(windows) {
            return file.to_owned();
        }
        let shell = windows_path(file);
        let is_bash = name(&shell) == "bash";
        let has_folder = shell.contains(['/', '\\', ':']);
        let git_bash = || self.git_bash().filter(|_| is_bash);
        if has_folder {
            let found = shell.starts_with('/').then(git_bash).flatten();
            return found.unwrap_or(shell);
        }
        let found = git_bash().or_else(|| self.which(&shell));
        found.unwrap_or(shell)
    }

    fn resolve(&self, file: &str) -> Option<String> {
        let shell = self.full(file);
        let path = windows_path(&shell);
        let rooted = Path::new(&path).is_absolute() || (cfg!(windows) && path.starts_with('/'));
        if rooted {
            return Path::new(&shell).is_file().then_some(shell);
        }
        self.which(&shell)
    }

    fn fallback(&self) -> String {
        if cfg!(windows) {
            let found = self.which("pwsh").or_else(|| self.which("powershell"));
            let command = || env::var("COMSPEC").ok().filter(|file| !file.is_empty());
            let found = found.or_else(|| self.git_bash()).or_else(command);
            return self.full(&found.unwrap_or_else(|| "cmd.exe".into()));
        }
        if cfg!(target_os = "macos") {
            return "/bin/zsh".into();
        }
        self.which("bash").unwrap_or_else(|| "/bin/sh".into())
    }
}

pub fn acceptable(lookup: &Lookup) -> String {
    let wanted = lookup.configured.filter(|file| !file.is_empty());
    let wanted = wanted.or(lookup.from_environment.filter(|file| !file.is_empty()));
    let wanted = wanted.filter(|file| !TERMINAL_ONLY.contains(&name(file).as_str()));
    let found = wanted.and_then(|file| lookup.resolve(file));
    found.unwrap_or_else(|| lookup.fallback())
}
