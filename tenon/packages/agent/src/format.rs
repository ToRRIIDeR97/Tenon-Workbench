use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Mutex, PoisonError};

use serde_json::{Map, Value};

use crate::instructions::find_up;
use crate::process::{command, which};
use crate::tools::files;
use crate::tools::paths::{resolve, Folder};

const FILE: &str = "$FILE";
const RUN_AS_BUN: (&str, &str) = ("BUN_BE_BUN", "1");

pub trait Packages: Sync {
    fn program(&self, package: &str) -> impl Future<Output = Option<String>> + Send;
}

#[derive(Clone, Copy, Debug)]
enum Rule {
    Found(&'static [&'static str]),
    Package {
        name: &'static str,
        args: &'static [&'static str],
        experimental: bool,
    },
    Beside {
        config: &'static str,
        program: &'static str,
        args: &'static [&'static str],
    },
    Biome,
    Ruff,
    Air,
    Uv,
    Ocaml,
    Pint,
}

#[derive(Clone, Copy, Debug)]
struct BuiltIn {
    key: &'static str,
    name: &'static str,
    extensions: &'static [&'static str],
    rule: Rule,
}

const BUILT_IN: &[BuiltIn] = &[
    BuiltIn {
        key: "biome",
        name: "biome",
        extensions: &[
            ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".html", ".htm", ".css",
            ".scss", ".sass", ".less", ".vue", ".svelte", ".json", ".jsonc", ".yaml", ".yml",
            ".toml", ".xml", ".md", ".mdx", ".graphql", ".gql",
        ],
        rule: Rule::Biome,
    },
    BuiltIn {
        key: "clang",
        name: "clang-format",
        extensions: &[
            ".c", ".cc", ".cpp", ".cxx", ".c++", ".h", ".hh", ".hpp", ".hxx", ".h++", ".ino", ".C",
            ".H",
        ],
        rule: Rule::Beside {
            config: ".clang-format",
            program: "clang-format",
            args: &["-i", FILE],
        },
    },
    BuiltIn {
        key: "cljfmt",
        name: "cljfmt",
        extensions: &[".clj", ".cljs", ".cljc", ".edn"],
        rule: Rule::Found(&["fix", "--quiet", FILE]),
    },
    BuiltIn {
        key: "dart",
        name: "dart",
        extensions: &[".dart"],
        rule: Rule::Found(&["format", FILE]),
    },
    BuiltIn {
        key: "dfmt",
        name: "dfmt",
        extensions: &[".d"],
        rule: Rule::Found(&["-i", FILE]),
    },
    BuiltIn {
        key: "gleam",
        name: "gleam",
        extensions: &[".gleam"],
        rule: Rule::Found(&["format", FILE]),
    },
    BuiltIn {
        key: "gofmt",
        name: "gofmt",
        extensions: &[".go"],
        rule: Rule::Found(&["-w", FILE]),
    },
    BuiltIn {
        key: "htmlbeautifier",
        name: "htmlbeautifier",
        extensions: &[".erb", ".html.erb"],
        rule: Rule::Found(&[FILE]),
    },
    BuiltIn {
        key: "ktlint",
        name: "ktlint",
        extensions: &[".kt", ".kts"],
        rule: Rule::Found(&["-F", FILE]),
    },
    BuiltIn {
        key: "latexindent",
        name: "latexindent",
        extensions: &[".tex"],
        rule: Rule::Found(&["-w", "-s", FILE]),
    },
    BuiltIn {
        key: "mix",
        name: "mix",
        extensions: &[".ex", ".exs", ".eex", ".heex", ".leex", ".neex", ".sface"],
        rule: Rule::Found(&["format", FILE]),
    },
    BuiltIn {
        key: "nixfmt",
        name: "nixfmt",
        extensions: &[".nix"],
        rule: Rule::Found(&[FILE]),
    },
    BuiltIn {
        key: "ocamlformat",
        name: "ocamlformat",
        extensions: &[".ml", ".mli"],
        rule: Rule::Ocaml,
    },
    BuiltIn {
        key: "ormolu",
        name: "ormolu",
        extensions: &[".hs"],
        rule: Rule::Found(&["-i", FILE]),
    },
    BuiltIn {
        key: "oxfmt",
        name: "oxfmt",
        extensions: &[".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"],
        rule: Rule::Package {
            name: "oxfmt",
            args: &[FILE],
            experimental: true,
        },
    },
    BuiltIn {
        key: "pint",
        name: "pint",
        extensions: &[".php"],
        rule: Rule::Pint,
    },
    BuiltIn {
        key: "prettier",
        name: "prettier",
        extensions: &[
            ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".html", ".htm", ".css",
            ".scss", ".sass", ".less", ".vue", ".svelte", ".json", ".jsonc", ".yaml", ".yml",
            ".toml", ".xml", ".md", ".mdx", ".graphql", ".gql",
        ],
        rule: Rule::Package {
            name: "prettier",
            args: &["--write", FILE],
            experimental: false,
        },
    },
    BuiltIn {
        key: "rlang",
        name: "air",
        extensions: &[".R"],
        rule: Rule::Air,
    },
    BuiltIn {
        key: "rubocop",
        name: "rubocop",
        extensions: &[".rb", ".rake", ".gemspec", ".ru"],
        rule: Rule::Found(&["--autocorrect", FILE]),
    },
    BuiltIn {
        key: "ruff",
        name: "ruff",
        extensions: &[".py", ".pyi"],
        rule: Rule::Ruff,
    },
    BuiltIn {
        key: "rustfmt",
        name: "rustfmt",
        extensions: &[".rs"],
        rule: Rule::Found(&[FILE]),
    },
    BuiltIn {
        key: "shfmt",
        name: "shfmt",
        extensions: &[".sh", ".bash"],
        rule: Rule::Found(&["-w", FILE]),
    },
    BuiltIn {
        key: "standardrb",
        name: "standardrb",
        extensions: &[".rb", ".rake", ".gemspec", ".ru"],
        rule: Rule::Found(&["--fix", FILE]),
    },
    BuiltIn {
        key: "terraform",
        name: "terraform",
        extensions: &[".tf", ".tfvars"],
        rule: Rule::Found(&["fmt", FILE]),
    },
    BuiltIn {
        key: "uvformat",
        name: "uv",
        extensions: &[".py", ".pyi"],
        rule: Rule::Uv,
    },
    BuiltIn {
        key: "zig",
        name: "zig",
        extensions: &[".zig", ".zon"],
        rule: Rule::Found(&["fmt", FILE]),
    },
];

#[derive(Clone, Debug)]
enum Source {
    Configured(Option<Vec<String>>),
    BuiltIn(Rule),
}

#[derive(Clone, Debug)]
struct Formatter {
    name: String,
    extensions: Vec<String>,
    environment: Vec<(String, String)>,
    source: Source,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Status {
    pub name: String,
    pub extensions: Vec<String>,
    pub enabled: bool,
}

#[derive(Default)]
pub struct Formatters {
    list: Vec<Formatter>,
    experimental: bool,
    known: Mutex<HashMap<String, Vec<String>>>,
}

pub struct Place<'a> {
    pub folder: Folder<'a>,
    pub programs: &'a Path,
}

fn texts(value: &Value) -> Option<Vec<String>> {
    let items = value.as_array()?.iter();
    Some(
        items
            .filter_map(|item| Some(item.as_str()?.to_owned()))
            .collect(),
    )
}

fn variables(value: &Value) -> impl Iterator<Item = (String, String)> + '_ {
    let items = value.as_object().into_iter().flatten();
    items.filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned())))
}

fn with_args(program: impl Into<String>, args: &[&str]) -> Option<Vec<String>> {
    let args = args.iter().map(|arg| (*arg).to_owned());
    Some([program.into()].into_iter().chain(args).collect())
}

fn is_set(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(text) => !text.is_empty(),
        Value::Number(number) => number.as_f64() != Some(0.0),
        _ => true,
    }
}

impl From<&BuiltIn> for Formatter {
    fn from(built_in: &BuiltIn) -> Self {
        let uses_bun = matches!(built_in.rule, Rule::Package { .. } | Rule::Biome);
        let environment = uses_bun.then(|| (RUN_AS_BUN.0.into(), RUN_AS_BUN.1.into()));
        Self {
            name: built_in.name.into(),
            extensions: built_in
                .extensions
                .iter()
                .map(|name| (*name).into())
                .collect(),
            environment: environment.into_iter().collect(),
            source: Source::BuiltIn(built_in.rule),
        }
    }
}

impl Place<'_> {
    fn which(&self, program: &str) -> Option<String> {
        which(program, self.programs)
    }

    fn above(&self, name: &str) -> Vec<String> {
        find_up(name, self.folder.directory, self.folder.worktree)
    }

    fn nearest_has(&self, name: &str, text: &str) -> bool {
        let nearest = self.above(name).into_iter().next();
        nearest.is_some_and(|file| files::read(&file).is_ok_and(|file| file.text.contains(text)))
    }

    fn lists(&self, manifest: &str, groups: [&str; 2], package: &str) -> bool {
        self.above(manifest).iter().any(|file| {
            let bytes = files::read_bytes(file).unwrap_or_default();
            let manifest: Value = serde_json::from_slice(&bytes).unwrap_or_default();
            groups.iter().any(|group| is_set(&manifest[group][package]))
        })
    }

    async fn output(&self, program: &str, args: &[&str]) -> Option<String> {
        let args: Vec<_> = args.iter().map(|arg| (*arg).to_owned()).collect();
        let output = command(program, &args, self.folder.directory)
            .output()
            .await
            .ok()?;
        let text = String::from_utf8_lossy(&output.stdout).into_owned();
        output.status.success().then_some(text)
    }

    fn ruff(&self) -> bool {
        self.which("ruff").is_some()
            && (self.nearest_has("pyproject.toml", "[tool.ruff]")
                || !self.above("ruff.toml").is_empty()
                || !self.above(".ruff.toml").is_empty()
                || ["requirements.txt", "pyproject.toml", "Pipfile"]
                    .iter()
                    .any(|name| self.nearest_has(name, "ruff")))
    }

    async fn find<P: Packages>(&self, name: &str, rule: Rule, packages: &P) -> Option<Vec<String>> {
        match rule {
            Rule::Found(args) => with_args(self.which(name)?, args),
            Rule::Package { name, args, .. } => {
                let groups = ["dependencies", "devDependencies"];
                if !self.lists("package.json", groups, name) {
                    return None;
                }
                with_args(packages.program(name).await?, args)
            }
            Rule::Biome => {
                let configs = ["biome.json", "biome.jsonc"];
                if configs.iter().all(|name| self.above(name).is_empty()) {
                    return None;
                }
                let program = packages.program("@biomejs/biome").await?;
                with_args(program, &["format", "--write", FILE])
            }
            Rule::Beside {
                config,
                program,
                args,
            } => {
                self.above(config).first()?;
                with_args(self.which(program)?, args)
            }
            Rule::Ruff => with_args(self.ruff().then_some("ruff")?, &["format", FILE]),
            Rule::Air => {
                let program = self.which("air")?;
                let help = self.output(&program, &["--help"]).await?;
                let first = help.split('\n').next().unwrap_or_default();
                let known = first.contains("R language") && first.contains("formatter");
                with_args(known.then_some(program)?, &["format", FILE])
            }
            Rule::Uv => {
                let program = self.which("uv").filter(|_| !self.ruff())?;
                self.output(&program, &["format", "--help"]).await?;
                with_args(program, &["format", "--", FILE])
            }
            Rule::Ocaml => {
                self.which("ocamlformat")?;
                self.above(".ocamlformat").first()?;
                with_args("ocamlformat", &["-i", FILE])
            }
            Rule::Pint => {
                let groups = ["require", "require-dev"];
                let listed = self.lists("composer.json", groups, "laravel/pint");
                with_args(listed.then_some("./vendor/bin/pint")?, &[FILE])
            }
        }
    }
}

impl Formatters {
    pub fn new(config: &Value, experimental: bool) -> Self {
        let mut formatters = Self {
            experimental,
            ..Self::default()
        };
        if !is_set(config) {
            return formatters;
        }
        formatters.list = BUILT_IN.iter().map(Formatter::from).collect();
        let empty = Map::new();
        let config = config.as_object().unwrap_or(&empty);
        let is_off = |name: &str| {
            config
                .get(name)
                .is_some_and(|item| item["disabled"] == true)
        };
        for (name, item) in config {
            if matches!(name.as_str(), "ruff" | "uv") && (is_off("ruff") || is_off("uv")) {
                formatters.remove("ruff");
                formatters.remove("uv");
            } else if is_off(name) {
                formatters.remove(name);
            } else {
                formatters.set(name, item);
            }
        }
        formatters
    }

    fn remove(&mut self, name: &str) {
        self.list.retain(|formatter| formatter.name != name);
    }

    fn set(&mut self, name: &str, item: &Value) {
        let built_in = BUILT_IN.iter().find(|built_in| built_in.key == name);
        let mut formatter = built_in.map_or_else(
            || Formatter {
                name: String::new(),
                extensions: Vec::new(),
                environment: Vec::new(),
                source: Source::Configured(None),
            },
            Formatter::from,
        );
        formatter.name = name.into();
        if let Some(extensions) = texts(&item["extensions"]) {
            formatter.extensions = extensions;
        }
        for (name, value) in variables(&item["environment"]) {
            formatter.environment.retain(|(known, _)| *known != name);
            formatter.environment.push((name, value));
        }
        if let Some(command) = texts(&item["command"]) {
            formatter.source = Source::Configured(Some(command));
        }
        match self.list.iter_mut().find(|known| known.name == name) {
            Some(known) => *known = formatter,
            None => self.list.push(formatter),
        }
    }

    async fn command<P: Packages>(
        &self,
        formatter: &Formatter,
        place: &Place<'_>,
        packages: &P,
    ) -> Option<Vec<String>> {
        let rule = match &formatter.source {
            Source::Configured(command) => return command.clone(),
            Source::BuiltIn(rule) => *rule,
        };
        if matches!(
            rule,
            Rule::Package {
                experimental: true,
                ..
            }
        ) && !self.experimental
        {
            return None;
        }
        let known = || self.known.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(command) = known().get(&formatter.name) {
            return Some(command.clone());
        }
        let found = place.find(&formatter.name, rule, packages).await?;
        known().insert(formatter.name.clone(), found.clone());
        Some(found)
    }

    pub async fn status<P: Packages>(&self, place: &Place<'_>, packages: &P) -> Vec<Status> {
        let mut list = Vec::with_capacity(self.list.len());
        for formatter in &self.list {
            list.push(Status {
                name: formatter.name.clone(),
                extensions: formatter.extensions.clone(),
                enabled: self.command(formatter, place, packages).await.is_some(),
            });
        }
        list
    }

    pub async fn format<P: Packages>(&self, place: &Place<'_>, packages: &P, file: &str) -> bool {
        let extension = Path::new(file)
            .extension()
            .map_or_else(String::new, |extension| {
                format!(".{}", extension.to_string_lossy())
            });
        let mut chosen = Vec::new();
        for formatter in &self.list {
            if formatter.extensions.contains(&extension) {
                let command = self.command(formatter, place, packages).await;
                chosen.extend(command.map(|command| (formatter, command)));
            }
        }
        for (formatter, parts) in &chosen {
            let parts: Vec<_> = parts
                .iter()
                .map(|part| part.replacen(FILE, file, 1))
                .collect();
            let Some((program, args)) = parts.split_first() else {
                continue;
            };
            let program = if program.starts_with("./") {
                resolve(place.folder.directory, program)
            } else {
                program.clone()
            };
            let mut command = command(&program, args, place.folder.directory);
            command.envs(
                formatter
                    .environment
                    .iter()
                    .map(|(name, value)| (name, value)),
            );
            command.stdout(Stdio::null()).stderr(Stdio::null());
            let _ = command.status().await;
        }
        !chosen.is_empty()
    }
}
