use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};

use regex::Regex;
use serde_json::{json, Value};
use tokio::process::Command;
use tokio::sync::Mutex;

use super::table::PROGRAMS;
use crate::ids;
use crate::process::{command, which, Running};
use crate::tools::paths::{parent_of, resolve, Folder};

const EXE: &str = if cfg!(windows) { ".exe" } else { "" };
const TYPESCRIPT: &str = "typescript/lib/tsserver.js";
const ESLINT_SOURCE: &str =
    "https://github.com/microsoft/vscode-eslint/archive/refs/heads/main.zip";
const ELIXIR_SOURCE: &str = "https://github.com/elixir-lsp/elixir-ls/archive/refs/heads/master.zip";
const JAVA_SOURCE: &str =
    "https://www.eclipse.org/downloads/download.php?file=/jdtls/snapshots/jdt-language-server-latest.tar.gz";
const TERRAFORM_RELEASE: &str =
    "https://api.releases.hashicorp.com/v1/releases/terraform-ls/latest";
const OLDEST_JAVA: u32 = 21;

pub trait Toolbox: Send + Sync + 'static {
    fn npm(
        &self,
        package: &str,
        binary: Option<&str>,
    ) -> impl Future<Output = Option<String>> + Send;
    fn download(&self, url: &str) -> impl Future<Output = Option<Vec<u8>>> + Send;
}

#[derive(Clone, Copy, Debug)]
pub enum Start {
    Found {
        program: &'static str,
        args: &'static [&'static str],
    },
    Npm {
        program: &'static str,
        package: &'static str,
        binary: Option<&'static str>,
        args: &'static [&'static str],
    },
    Install {
        program: &'static str,
        needs: &'static [&'static str],
        command: &'static [&'static str],
        args: &'static [&'static str],
    },
    Astro,
    Biome,
    Clangd,
    Elixir,
    Eslint,
    Java,
    Kotlin,
    Lua,
    Oxlint,
    Pyright,
    Roslyn {
        is_razor: bool,
    },
    SourceKit,
    Terraform,
    Texlab,
    Tinymist,
    Ty,
    Typescript,
    Zls,
}

pub struct Launch<'a, T> {
    pub root: &'a str,
    pub folder: Folder<'a>,
    pub programs: &'a str,
    pub home: &'a str,
    pub can_download: bool,
    pub toolbox: &'a T,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Plan {
    pub program: String,
    pub args: Vec<String>,
    pub settings: Option<Value>,
}

#[derive(Clone, Copy)]
struct Machine {
    system: &'static str,
    chip: &'static str,
}

const MACHINE: Machine = Machine {
    system: std::env::consts::OS,
    chip: std::env::consts::ARCH,
};

fn plan(program: impl Into<String>, args: &[&str]) -> Plan {
    Plan {
        program: program.into(),
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
        settings: None,
    }
}

impl Plan {
    fn with(mut self, settings: Value) -> Self {
        self.settings = Some(settings);
        self
    }
}

fn exists(path: &str) -> bool {
    Path::new(path).exists()
}

fn is_package(folder: &Path) -> bool {
    let manifest = fs::read(folder.join("package.json")).unwrap_or_default();
    let manifest: Value = serde_json::from_slice(&manifest).unwrap_or_default();
    if !manifest["exports"].is_null() {
        return true;
    }
    let main = manifest["main"].as_str().map(|main| folder.join(main));
    let entries = main.iter().flat_map(|main| {
        let with_ending = main.with_added_extension("js");
        [main.clone(), with_ending, main.join("index.js")]
    });
    let mut entries = entries.chain([folder.join("index.js")]);
    entries.any(|file| file.is_file())
}

fn module(id: &str, folder: &str) -> Option<String> {
    let mut folders = Path::new(folder).ancestors();
    let found = folders.find_map(|folder| {
        let found = folder.join("node_modules").join(id);
        (found.is_file() || is_package(&found)).then_some(found)
    })?;
    let found = fs::canonicalize(&found).unwrap_or(found);
    Some(found.to_string_lossy().into_owned())
}

#[cfg(unix)]
fn allow_running(path: &str) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o755));
}

#[cfg(not(unix))]
fn allow_running(_path: &str) {}

impl Machine {
    fn is_windows(self) -> bool {
        self.system == "windows"
    }

    fn zls(self) -> Option<String> {
        let kind = if self.is_windows() { "zip" } else { "tar.xz" };
        let is_known = matches!(self.chip, "x86_64" | "aarch64")
            || (self.chip == "x86" && self.system != "macos");
        let is_known = is_known && matches!(self.system, "linux" | "macos" | "windows");
        is_known.then(|| format!("zls-{}-{}.{kind}", self.chip, self.system))
    }

    fn lua(self, tag: &str) -> Option<String> {
        let place = match (self.system, self.chip) {
            ("macos", "aarch64") => "darwin-arm64.tar.gz",
            ("macos", "x86_64") => "darwin-x64.tar.gz",
            ("linux", "x86_64") => "linux-x64.tar.gz",
            ("linux", "aarch64") => "linux-arm64.tar.gz",
            ("windows", "x86_64") => "win32-x64.zip",
            ("windows", "x86") => "win32-ia32.zip",
            _ => return None,
        };
        Some(format!("lua-language-server-{tag}-{place}"))
    }

    fn lua_folder(self) -> String {
        let chip = match self.chip {
            "aarch64" => "arm64",
            "x86_64" => "x64",
            "x86" => "ia32",
            other => other,
        };
        let system = match self.system {
            "macos" => "darwin",
            "windows" => "win32",
            other => other,
        };
        format!("lua-language-server-{chip}-{system}")
    }

    fn kotlin(self) -> Option<&'static str> {
        Some(match (self.system, self.chip) {
            ("macos", "x86_64") => "mac-x64",
            ("macos", "aarch64") => "mac-aarch64",
            ("linux", "x86_64") => "linux-x64",
            ("linux", "aarch64") => "linux-aarch64",
            ("windows", "x86_64") => "win-x64",
            ("windows", "aarch64") => "win-aarch64",
            _ => return None,
        })
    }

    fn arm_or_intel(self) -> &'static str {
        if self.chip == "aarch64" {
            "aarch64"
        } else {
            "x86_64"
        }
    }

    fn texlab(self) -> String {
        let (system, kind) = match self.system {
            "macos" => ("macos", "tar.gz"),
            "windows" => ("windows", "zip"),
            _ => ("linux", "tar.gz"),
        };
        format!("texlab-{}-{system}.{kind}", self.arm_or_intel())
    }

    fn tinymist(self) -> String {
        let place = match self.system {
            "macos" => "apple-darwin.tar.gz",
            "windows" => "pc-windows-msvc.zip",
            _ => "unknown-linux-gnu.tar.gz",
        };
        format!("tinymist-{}-{place}", self.arm_or_intel())
    }

    fn terraform(self, release: &Value) -> Option<&str> {
        let chip = if self.chip == "aarch64" {
            "arm64"
        } else {
            "amd64"
        };
        let system = if self.system == "macos" {
            "darwin"
        } else {
            self.system
        };
        let mut builds = release["builds"].as_array()?.iter();
        let build = builds.find(|build| build["arch"] == chip && build["os"] == system)?;
        build["url"].as_str().filter(|url| !url.is_empty())
    }

    fn clangd(self, release: &Value) -> Option<(&str, &str)> {
        let system = match self.system {
            "macos" => "mac",
            "linux" => "linux",
            "windows" => "windows",
            _ => return None,
        };
        let tag = release["tag_name"].as_str().filter(|tag| !tag.is_empty())?;
        let assets = release["assets"].as_array()?.iter();
        let assets: Vec<_> = assets
            .filter_map(|asset| {
                let name = asset["name"].as_str()?;
                let url = asset["browser_download_url"].as_str()?;
                let is_match = !url.is_empty() && name.contains(system) && name.contains(tag);
                is_match.then_some((name, url))
            })
            .collect();
        let ending = |end: &str| assets.iter().find(|(name, _)| name.ends_with(end)).copied();
        ending(".zip").or_else(|| ending(".tar.xz"))
    }
}

fn asset<'a>(release: &'a Value, name: &str) -> Option<&'a str> {
    let mut assets = release["assets"].as_array()?.iter();
    let asset = assets.find(|asset| asset["name"] == name)?;
    let url = asset["browser_download_url"].as_str();
    url.filter(|url| !url.is_empty())
}

fn latest(repository: &str) -> String {
    format!("https://api.github.com/repos/{repository}/releases/latest")
}

impl<T: Toolbox> Launch<'_, T> {
    fn which(&self, program: &str) -> Option<String> {
        which(program, Path::new(self.programs))
    }

    fn installed(&self, name: &str) -> String {
        resolve(self.programs, name)
    }

    fn command(&self, parts: &[&str], cwd: &str) -> Option<Command> {
        let program = self.which(parts[0])?;
        let args = parts[1..].iter().map(|part| match *part {
            PROGRAMS => self.programs.to_owned(),
            part => part.to_owned(),
        });
        Some(command(&program, &args.collect::<Vec<_>>(), cwd))
    }

    async fn output(&self, parts: &[&str], cwd: &str) -> Option<Output> {
        self.command(parts, cwd)?.output().await.ok()
    }

    async fn run(&self, parts: &[&str], cwd: &str) -> bool {
        let output = self.output(parts, cwd).await;
        output.is_some_and(|output| output.status.success())
    }

    async fn release(&self, url: &str) -> Option<Value> {
        serde_json::from_slice(&self.toolbox.download(url).await?).ok()
    }

    async fn unpack(&self, url: &str, name: &str, folder: &str, extra: &[&str]) -> Option<()> {
        let archive = resolve(folder, name);
        let bytes = self.toolbox.download(url).await?;
        fs::create_dir_all(folder).ok()?;
        fs::write(&archive, bytes).ok()?;
        let is_done = if name.ends_with(".zip") {
            self.unzip(&archive, folder).await
        } else {
            let flags = if name.ends_with(".xz") { "-xf" } else { "-xzf" };
            let parts = [&["tar", flags, &archive], extra].concat();
            self.run(&parts, folder).await
        };
        let _ = fs::remove_file(&archive);
        is_done.then_some(())
    }

    async fn unzip(&self, archive: &str, folder: &str) -> bool {
        if !cfg!(windows) {
            return self
                .run(&["unzip", "-o", "-q", archive, "-d", folder], folder)
                .await;
        }
        let script = "$global:ProgressPreference = 'SilentlyContinue'; Expand-Archive -LiteralPath $env:TENON_ZIP_SRC -DestinationPath $env:TENON_ZIP_DEST -Force";
        let parts = [
            "powershell",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            script,
        ];
        let Some(mut command) = self.command(&parts, folder) else {
            return false;
        };
        command
            .env("TENON_ZIP_SRC", archive)
            .env("TENON_ZIP_DEST", folder);
        command
            .output()
            .await
            .is_ok_and(|output| output.status.success())
    }

    fn unpacked(&self, path: String) -> Option<String> {
        if !exists(&path) {
            return None;
        }
        allow_running(&path);
        Some(path)
    }

    async fn released(
        &self,
        program: &str,
        url: &str,
        name: &str,
        extra: &[&str],
    ) -> Option<String> {
        self.unpack(url, name, self.programs, extra).await?;
        self.unpacked(self.installed(&format!("{program}{EXE}")))
    }

    async fn npm(&self, program: &str, package: &str, binary: Option<&str>) -> Option<String> {
        if let Some(found) = self.which(program) {
            return Some(found);
        }
        if !self.can_download {
            return None;
        }
        self.toolbox.npm(package, binary).await
    }

    async fn install(&self, program: &str, needs: &[&str], parts: &[&str]) -> Option<String> {
        if let Some(found) = self.which(program) {
            return Some(found);
        }
        if !self.can_download || !needs.iter().all(|need| self.which(need).is_some()) {
            return None;
        }
        let mut command = self.command(parts, self.folder.directory)?;
        if program == "gopls" {
            command.env("GOBIN", self.programs);
        }
        let output = command.output().await.ok()?;
        let is_done = output.status.success();
        is_done.then(|| self.installed(&format!("{program}{EXE}")))
    }

    fn python(&self) -> (Vec<String>, Value) {
        let own = std::env::var("VIRTUAL_ENV").ok();
        let near = [".venv", "venv"].map(|name| resolve(self.root, name));
        let folders: Vec<_> = own.into_iter().chain(near).collect();
        let mut pythons = folders
            .iter()
            .map(|folder| in_environment(folder, "python"));
        let settings = match pythons.find(|python| exists(python)) {
            Some(python) => json!({ "pythonPath": python }),
            None => json!({}),
        };
        (folders, settings)
    }

    async fn pyright(&self) -> Option<Plan> {
        let binary = Some("pyright-langserver");
        let program = self.npm("pyright-langserver", "pyright", binary).await?;
        Some(plan(program, &["--stdio"]).with(self.python().1))
    }

    fn ty(&self) -> Option<Plan> {
        let (folders, settings) = self.python();
        let mut near = folders.iter().map(|folder| in_environment(folder, "ty"));
        let program = self
            .which("ty")
            .or_else(|| near.find(|program| exists(program)))?;
        Some(plan(program, &["server"]).with(settings))
    }

    async fn typescript(&self) -> Option<Plan> {
        let server = module(TYPESCRIPT, self.folder.directory)?;
        let program = self.toolbox.npm("typescript-language-server", None).await?;
        let settings = json!({ "tsserver": { "path": server } });
        Some(plan(program, &["--stdio"]).with(settings))
    }

    async fn astro(&self) -> Option<Plan> {
        let library = parent_of(&module(TYPESCRIPT, self.folder.directory)?);
        let program = self
            .npm("astro-ls", "@astrojs/language-server", None)
            .await?;
        let settings = json!({ "typescript": { "tsdk": library } });
        Some(plan(program, &["--stdio"]).with(settings))
    }

    async fn biome(&self) -> Option<Plan> {
        let local = resolve(self.root, "node_modules/.bin/biome");
        let found = exists(&local).then_some(local);
        let program = match found.or_else(|| self.which("biome")) {
            Some(program) => program,
            None => {
                module("biome", self.root)?;
                self.toolbox.npm("biome", None).await?
            }
        };
        Some(plan(program, &["lsp-proxy", "--stdio"]))
    }

    async fn eslint(&self) -> Option<Plan> {
        module("eslint", self.folder.directory)?;
        let server = self.installed("vscode-eslint/server/out/eslintServer.js");
        if !exists(&server) {
            if !self.can_download {
                return None;
            }
            self.unpack(ESLINT_SOURCE, "vscode-eslint.zip", self.programs, &[])
                .await?;
            let folder = self.installed("vscode-eslint");
            let _ = fs::remove_dir_all(&folder);
            fs::rename(self.installed("vscode-eslint-main"), &folder).ok()?;
            for parts in [&["npm", "install"][..], &["npm", "run", "compile"]] {
                if !self.run(parts, &folder).await {
                    return None;
                }
            }
        }
        Some(plan(self.which("node")?, &[&server, "--stdio"]))
    }

    fn nearby_program(&self, name: &str) -> Option<String> {
        let name = if cfg!(windows) {
            format!("{name}.cmd")
        } else {
            name.to_owned()
        };
        let target = format!("node_modules/.bin/{name}");
        let folders = crate::instructions::folders(self.root, self.folder.worktree);
        let mut found = folders.map(|folder| resolve(&folder, &target));
        found.find(|program| exists(program))
    }

    async fn oxlint(&self) -> Option<Plan> {
        let find = |name| self.nearby_program(name).or_else(|| self.which(name));
        if let Some(program) = find("oxlint") {
            let help = command(&program, &["--help".into()], self.root)
                .output()
                .await;
            let help = help.map(|help| help.stdout).unwrap_or_default();
            if String::from_utf8_lossy(&help).contains("--lsp") {
                return Some(plan(program, &["--lsp"]));
            }
        }
        Some(plan(find("oxc_language_server")?, &[]))
    }

    async fn source_kit(&self) -> Option<Plan> {
        if let Some(program) = self.which("sourcekit-lsp") {
            return Some(plan(program, &[]));
        }
        let parts = ["xcrun", "--find", "sourcekit-lsp"];
        let found = self.output(&parts, self.root).await?;
        let program = String::from_utf8_lossy(&found.stdout).trim().to_owned();
        found.status.success().then(|| plan(program, &[]))
    }

    async fn elixir(&self) -> Option<Plan> {
        if let Some(program) = self.which("elixir-ls") {
            return Some(plan(program, &[]));
        }
        let name = if cfg!(windows) {
            "language_server.bat"
        } else {
            "language_server.sh"
        };
        let folder = self.installed("elixir-ls-master");
        let program = resolve(&folder, &format!("release/{name}"));
        if !exists(&program) {
            if self.which("elixir").is_none() || !self.can_download {
                return None;
            }
            self.unpack(ELIXIR_SOURCE, "elixir-ls.zip", self.programs, &[])
                .await?;
            let steps: [&[&str]; 3] = [
                &["mix", "deps.get"],
                &["mix", "compile"],
                &["mix", "elixir_ls.release2", "-o", "release"],
            ];
            for parts in steps {
                let mut command = self.command(parts, &folder)?;
                if std::env::var_os("MIX_ENV").is_none() {
                    command.env("MIX_ENV", "prod");
                }
                let output = command.output().await.ok()?;
                output.status.success().then_some(())?;
            }
        }
        Some(plan(program, &[]))
    }

    async fn zls(&self) -> Option<Plan> {
        if let Some(program) = self.which("zls") {
            return Some(plan(program, &[]));
        }
        if self.which("zig").is_none() || !self.can_download {
            return None;
        }
        let release = self.release(&latest("zigtools/zls")).await?;
        let name = MACHINE.zls()?;
        let program = self
            .released("zls", asset(&release, &name)?, &name, &[])
            .await?;
        Some(plan(program, &[]))
    }

    async fn texlab(&self) -> Option<Plan> {
        if let Some(program) = self.which("texlab") {
            return Some(plan(program, &[]));
        }
        if !self.can_download {
            return None;
        }
        let release = self.release(&latest("latex-lsp/texlab")).await?;
        let name = MACHINE.texlab();
        let program = self
            .released("texlab", asset(&release, &name)?, &name, &[])
            .await?;
        Some(plan(program, &[]))
    }

    async fn tinymist(&self) -> Option<Plan> {
        if let Some(program) = self.which("tinymist") {
            return Some(plan(program, &[]));
        }
        if !self.can_download {
            return None;
        }
        let release = self.release(&latest("Myriad-Dreamin/tinymist")).await?;
        let name = MACHINE.tinymist();
        let url = asset(&release, &name)?;
        let extra = ["--strip-components=1"];
        let program = self.released("tinymist", url, &name, &extra).await?;
        Some(plan(program, &[]))
    }

    async fn terraform(&self) -> Option<Plan> {
        let program = match self.which("terraform-ls") {
            Some(program) => program,
            None if !self.can_download => return None,
            None => {
                let release = self.release(TERRAFORM_RELEASE).await?;
                let url = MACHINE.terraform(&release)?;
                self.released("terraform-ls", url, "terraform-ls.zip", &[])
                    .await?
            }
        };
        let features = json!({ "prefillRequiredFields": true, "validateOnSave": true });
        let settings = json!({ "experimentalFeatures": features });
        Some(plan(program, &["serve"]).with(settings))
    }

    async fn lua(&self) -> Option<Plan> {
        if let Some(program) = self.which("lua-language-server") {
            return Some(plan(program, &[]));
        }
        if !self.can_download {
            return None;
        }
        let release = self.release(&latest("LuaLS/lua-language-server")).await?;
        let name = MACHINE.lua(release["tag_name"].as_str()?)?;
        let url = asset(&release, &name)?;
        let folder = self.installed(&MACHINE.lua_folder());
        let _ = fs::remove_dir_all(&folder);
        self.unpack(url, &name, &folder, &[]).await?;
        let program = resolve(&folder, &format!("bin/lua-language-server{EXE}"));
        Some(plan(self.unpacked(program)?, &[]))
    }

    async fn kotlin(&self) -> Option<Plan> {
        let folder = self.installed("kotlin-ls");
        let name = if cfg!(windows) {
            "kotlin-lsp.cmd"
        } else {
            "kotlin-lsp.sh"
        };
        let program = resolve(&folder, name);
        if !exists(&program) {
            if !self.can_download {
                return None;
            }
            let release = self.release(&latest("Kotlin/kotlin-lsp")).await?;
            let version = release["name"].as_str()?;
            let version = version.strip_prefix('v').unwrap_or(version);
            if version.is_empty() || version.contains(['/', '\\']) {
                return None;
            }
            let place = MACHINE.kotlin()?;
            let url = format!(
                "https://download-cdn.jetbrains.com/kotlin-lsp/{version}/kotlin-lsp-{version}-{place}.zip"
            );
            self.unpack(&url, "kotlin-ls.zip", &folder, &[]).await?;
        }
        Some(plan(self.unpacked(program)?, &["--stdio"]))
    }

    async fn clangd(&self) -> Option<Plan> {
        let args = ["--background-index", "--clang-tidy"];
        let name = format!("clangd{EXE}");
        let direct = self.installed(&name);
        let found = self
            .which("clangd")
            .or_else(|| exists(&direct).then_some(direct));
        if let Some(program) = found {
            return Some(plan(program, &args));
        }
        let folders = fs::read_dir(self.programs).into_iter().flatten().flatten();
        for folder in folders {
            let is_ours = folder.file_name().to_string_lossy().starts_with("clangd_");
            let program = folder.path().join("bin").join(&name);
            if is_ours && program.exists() {
                return Some(plan(program.to_string_lossy(), &args));
            }
        }
        if !self.can_download {
            return None;
        }
        let release = self.release(&latest("clangd/clangd")).await?;
        let (archive, url) = MACHINE.clangd(&release)?;
        if archive.contains(['/', '\\']) {
            return None;
        }
        self.unpack(url, archive, self.programs, &[]).await?;
        let tag = release["tag_name"].as_str()?;
        let program = self.installed(&format!("clangd_{tag}/bin/{name}"));
        let program = self.unpacked(program)?;
        #[cfg(unix)]
        {
            let link = self.installed("clangd");
            let _ = fs::remove_file(&link);
            let _ = std::os::unix::fs::symlink(&program, link);
        }
        Some(plan(program, &args))
    }

    async fn java(&self) -> Option<Plan> {
        let java = self.which("java")?;
        let version = self.output(&["java", "-version"], self.root).await?;
        let version = String::from_utf8_lossy(&version.stderr).into_owned();
        let pattern = Regex::new(r#""(\d+)\.\d+\.\d+""#).expect("a valid pattern");
        let version = pattern.captures(&version)?[1].parse::<u32>().ok()?;
        if version < OLDEST_JAVA {
            return None;
        }
        let folder = self.installed("jdtls");
        let plugins = resolve(&folder, "plugins");
        if !exists(&plugins) {
            if !self.can_download {
                return None;
            }
            self.unpack(JAVA_SOURCE, "release.tar.gz", &folder, &[])
                .await?;
        }
        let jars = fs::read_dir(&plugins).ok()?.flatten();
        let mut jars = jars.map(|jar| jar.file_name().to_string_lossy().into_owned());
        let jar = jars.find(|name| {
            name.starts_with("org.eclipse.equinox.launcher_") && name.ends_with(".jar")
        })?;
        let config = match MACHINE.system {
            "macos" => "config_mac",
            "windows" => "config_win",
            _ => "config_linux",
        };
        let data = std::env::temp_dir().join(ids::ascending("tenon-jdtls-data"));
        fs::create_dir(&data).ok()?;
        let args = [
            "-jar",
            &resolve(&plugins, &jar),
            "-configuration",
            &resolve(&folder, config),
            "-data",
            &data.to_string_lossy(),
            "-Declipse.application=org.eclipse.jdt.ls.core.id1",
            "-Dosgi.bundles.defaultStartLevel=4",
            "-Declipse.product=org.eclipse.jdt.ls.core.product",
            "-Dlog.level=ALL",
            "--add-modules=ALL-SYSTEM",
            "--add-opens java.base/java.util=ALL-UNNAMED",
            "--add-opens java.base/java.lang=ALL-UNNAMED",
        ];
        Some(plan(java, &args))
    }

    fn dotnet_tool(&self) -> Option<String> {
        const NAME: &str = "roslyn-language-server";
        let name = if cfg!(windows) {
            format!("{NAME}.cmd")
        } else {
            NAME.to_owned()
        };
        let home = std::env::var("DOTNET_CLI_HOME").unwrap_or_else(|_| self.home.to_owned());
        let tool = resolve(&home, &format!(".dotnet/tools/{name}"));
        self.which(NAME).or_else(|| exists(&tool).then_some(tool))
    }

    async fn roslyn(&self, is_razor: bool) -> Option<Plan> {
        static INSTALLING: Mutex<()> = Mutex::const_new(());
        let program = {
            let _turn = INSTALLING.lock().await;
            if self.dotnet_tool().is_none() && self.can_download {
                let tool = "roslyn-language-server";
                let parts = [
                    "dotnet",
                    "tool",
                    "install",
                    "--global",
                    tool,
                    "--prerelease",
                ];
                self.run(&parts, self.folder.directory)
                    .await
                    .then_some(())?;
            }
            self.dotnet_tool()?
        };
        let mut found = plan(program, &["--stdio", "--autoLoadProjects"]);
        if is_razor {
            let razor = self.razor()?;
            let file = |name: &str| razor.join(name).to_string_lossy().into_owned();
            let compiler = file("Microsoft.CodeAnalysis.Razor.Compiler.dll");
            let targets = file("Targets/Microsoft.NET.Sdk.Razor.DesignTime.targets");
            found.args.extend([
                format!("--razorSourceGenerator={compiler}"),
                format!("--razorDesignTimePath={targets}"),
                "--extension".into(),
                file("Microsoft.VisualStudioCode.RazorExtension.dll"),
            ]);
        }
        Some(found)
    }

    fn razor(&self) -> Option<PathBuf> {
        let own = std::env::var("VSCODE_EXTENSIONS").ok();
        let names = [
            ".vscode",
            ".vscode-insiders",
            ".vscode-server",
            ".vscode-server-insiders",
        ];
        let known = names.map(|name| resolve(self.home, &format!("{name}/extensions")));
        own.into_iter().chain(known).find_map(|root| {
            let entries = fs::read_dir(root).into_iter().flatten().flatten();
            let mut found: Vec<_> = entries
                .filter(|entry| {
                    let name = entry.file_name();
                    name.to_string_lossy().starts_with("ms-dotnettools.csharp-")
                        && entry.file_type().is_ok_and(|kind| kind.is_dir())
                })
                .map(|entry| {
                    let modified = entry.metadata().and_then(|meta| meta.modified()).ok();
                    (modified, entry.path().join(".razorExtension"))
                })
                .collect();
            found.sort_by_key(|(modified, _)| std::cmp::Reverse(*modified));
            let files = [
                "Microsoft.CodeAnalysis.Razor.Compiler.dll",
                "Targets/Microsoft.NET.Sdk.Razor.DesignTime.targets",
                "Microsoft.VisualStudioCode.RazorExtension.dll",
            ];
            let mut found = found.into_iter().map(|(_, folder)| folder);
            found.find(|folder| files.iter().all(|file| folder.join(file).exists()))
        })
    }

    pub async fn plan(&self, start: Start) -> Option<Plan> {
        match start {
            Start::Found { program, args } => Some(plan(self.which(program)?, args)),
            Start::Npm {
                program,
                package,
                binary,
                args,
            } => {
                let found = plan(self.npm(program, package, binary).await?, args);
                Some(match program {
                    "intelephense" => found.with(json!({ "telemetry": { "enabled": false } })),
                    "svelteserver" | "vue-language-server" => found.with(json!({})),
                    _ => found,
                })
            }
            Start::Install {
                program,
                needs,
                command,
                args,
            } => Some(plan(self.install(program, needs, command).await?, args)),
            Start::Astro => self.astro().await,
            Start::Biome => self.biome().await,
            Start::Clangd => self.clangd().await,
            Start::Elixir => self.elixir().await,
            Start::Eslint => self.eslint().await,
            Start::Java => self.java().await,
            Start::Kotlin => self.kotlin().await,
            Start::Lua => self.lua().await,
            Start::Oxlint => self.oxlint().await,
            Start::Pyright => self.pyright().await,
            Start::Roslyn { is_razor } => self.roslyn(is_razor).await,
            Start::SourceKit => self.source_kit().await,
            Start::Terraform => self.terraform().await,
            Start::Texlab => self.texlab().await,
            Start::Tinymist => self.tinymist().await,
            Start::Ty => self.ty(),
            Start::Typescript => self.typescript().await,
            Start::Zls => self.zls().await,
        }
    }
}

pub fn spawn(plan: &Plan, root: &str, env: &[(String, String)]) -> Option<Running> {
    let mut command = command(&plan.program, &plan.args, root);
    command.envs(env.iter().map(|(name, value)| (name, value)));
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command.kill_on_drop(false);
    command.spawn().ok().map(Running::new)
}

fn in_environment(folder: &str, program: &str) -> String {
    if cfg!(windows) {
        resolve(folder, &format!("Scripts/{program}.exe"))
    } else {
        resolve(folder, &format!("bin/{program}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn on(system: &'static str, chip: &'static str) -> Machine {
        Machine { system, chip }
    }

    #[test]
    fn names_the_right_download() {
        let mac = on("macos", "aarch64");
        let windows = on("windows", "x86_64");
        let linux = on("linux", "x86_64");
        assert_eq!(mac.zls().unwrap(), "zls-aarch64-macos.tar.xz");
        assert_eq!(windows.zls().unwrap(), "zls-x86_64-windows.zip");
        assert_eq!(on("macos", "x86").zls(), None);
        assert_eq!(
            mac.lua("3.1").unwrap(),
            "lua-language-server-3.1-darwin-arm64.tar.gz"
        );
        assert_eq!(on("windows", "aarch64").lua("3.1"), None);
        assert_eq!(windows.lua_folder(), "lua-language-server-x64-win32");
        assert_eq!(mac.kotlin(), Some("mac-aarch64"));
        assert_eq!(windows.texlab(), "texlab-x86_64-windows.zip");
        assert_eq!(mac.tinymist(), "tinymist-aarch64-apple-darwin.tar.gz");
        assert_eq!(linux.tinymist(), "tinymist-x86_64-unknown-linux-gnu.tar.gz");
        let builds = json!({ "builds": [
            { "arch": "amd64", "os": "windows", "url": "one" },
            { "arch": "arm64", "os": "darwin", "url": "two" },
        ] });
        assert_eq!(windows.terraform(&builds), Some("one"));
        assert_eq!(mac.terraform(&builds), Some("two"));
        assert_eq!(linux.terraform(&builds), None);
        let assets = json!({ "tag_name": "19", "assets": [
            { "name": "clangd-mac-18.zip", "browser_download_url": "old" },
            { "name": "clangd-mac-19.tar.xz", "browser_download_url": "tar" },
            { "name": "clangd-mac-19.zip", "browser_download_url": "zip" },
        ] });
        assert_eq!(mac.clangd(&assets), Some(("clangd-mac-19.zip", "zip")));
        assert_eq!(linux.clangd(&assets), None);
    }
}
