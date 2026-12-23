use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::{Captures, Regex};
use tenon_engine::json::js_trim;
use tenon_engine::planner::store::windows_path;
use tree_sitter::{Node, Parser, Tree};

use super::{arity, is_powershell, name};
use crate::tools::paths::{self, Folder};

const CHANGES_FOLDER: [&str; 6] = [
    "cd",
    "chdir",
    "popd",
    "pushd",
    "push-location",
    "set-location",
];
const TOUCHES_FILES: [&str; 16] = [
    "rm",
    "cp",
    "mv",
    "mkdir",
    "touch",
    "chmod",
    "chown",
    "cat",
    "get-content",
    "set-content",
    "add-content",
    "copy-item",
    "move-item",
    "remove-item",
    "new-item",
    "rename-item",
];
const CMD_TOUCHES_FILES: [&str; 12] = [
    "copy", "del", "dir", "erase", "md", "mkdir", "move", "rd", "ren", "rename", "rmdir", "type",
];
const PATH_FLAGS: [&str; 3] = ["-destination", "-literalpath", "-path"];
const SWITCHES: [&str; 7] = [
    "-confirm",
    "-debug",
    "-force",
    "-nonewline",
    "-recurse",
    "-verbose",
    "-whatif",
];

static BRACED: LazyLock<Regex> = LazyLock::new(|| pattern(r"\$\{(?i-u:env):([^}]+)\}"));
static PLAIN: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u)\$env:([A-Za-z_][A-Za-z0-9_]*)"));
static AUTOMATIC: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u)\$(HOME|PWD|PSHOME)"));

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("a fixed pattern")
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Scan {
    pub folders: Vec<String>,
    pub patterns: Vec<String>,
    pub always: Vec<String>,
}

struct Part {
    kind: &'static str,
    text: String,
}

struct Reader<'a> {
    units: &'a [u16],
    shell: &'a str,
    cwd: &'a str,
    powershell: bool,
    cmd: bool,
}

fn add(list: &mut Vec<String>, item: String) {
    if !list.contains(&item) {
        list.push(item);
    }
}

fn parse(units: &[u16], powershell: bool) -> Result<Tree, String> {
    let language = if powershell {
        tree_sitter_powershell::LANGUAGE
    } else {
        tree_sitter_bash::LANGUAGE
    };
    let mut parser = Parser::new();
    let ready = parser.set_language(&language.into());
    ready.map_err(|error| error.to_string())?;
    let tree = parser.parse_utf16_le(units, None);
    tree.ok_or_else(|| "Failed to parse command".into())
}

fn commands<'t>(tree: &'t Tree) -> Vec<Node<'t>> {
    let mut found = Vec::new();
    let mut cursor = tree.walk();
    loop {
        if cursor.node().kind() == "command" {
            found.push(cursor.node());
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return found;
            }
        }
    }
}

fn unquote(text: &str) -> &str {
    let quoted = |mark: char| text.strip_prefix(mark)?.strip_suffix(mark);
    quoted('"').or_else(|| quoted('\'')).unwrap_or(text)
}

fn home_folder() -> String {
    let home = std::env::home_dir().unwrap_or_default();
    home.to_string_lossy().into_owned()
}

fn join(folder: &str, rest: &str) -> String {
    let joined = PathBuf::from(folder).join(rest.trim_start_matches(['/', '\\']));
    joined.to_string_lossy().into_owned()
}

fn home(text: &str) -> String {
    if text == "~" {
        return home_folder();
    }
    match text.strip_prefix("~/").or_else(|| text.strip_prefix("~\\")) {
        Some(rest) => join(&home_folder(), rest),
        None => text.to_owned(),
    }
}

fn variable(found: &Captures) -> String {
    std::env::var_os(&found[1]).map_or(String::new(), |value| value.to_string_lossy().into_owned())
}

fn provided(text: &str) -> Option<&str> {
    let letters = text.bytes().take_while(u8::is_ascii_alphabetic).count();
    let one_line = |rest: &str| !rest.contains(['\n', '\r', '\u{2028}', '\u{2029}']);
    let (scheme, rest) = text.split_at(letters);
    if letters == 0 || !rest.starts_with(':') || !one_line(rest) {
        return Some(text);
    }
    if let Some(rest) = rest.strip_prefix("::") {
        return scheme.eq_ignore_ascii_case("filesystem").then_some(rest);
    }
    (letters == 1).then_some(text)
}

fn is_dynamic(text: &str, powershell: bool) -> bool {
    if text.starts_with('(') || text.starts_with("@(") {
        return true;
    }
    if text.contains("$(") || text.contains("${") || text.contains('`') {
        return true;
    }
    text.match_indices('$').any(|(at, _)| {
        let next = text.as_bytes().get(at + 1..at + 5);
        !powershell || !next.is_some_and(|next| next.eq_ignore_ascii_case(b"env:"))
    })
}

impl<'a> Reader<'a> {
    fn text(&self, node: Node) -> String {
        String::from_utf16_lossy(&self.units[node.start_byte() / 2..node.end_byte() / 2])
    }

    fn parts(&self, node: Node) -> Vec<Part> {
        let mut found = Vec::new();
        let part = |node: Node| Part {
            kind: node.kind(),
            text: self.text(node),
        };
        for child in node.children(&mut node.walk()) {
            match child.kind() {
                "command_elements" => {
                    let items = child.children(&mut child.walk()).collect::<Vec<_>>();
                    let items = items.into_iter();
                    let items = items.filter(|item| {
                        !matches!(item.kind(), "command_argument_sep" | "redirection")
                    });
                    found.extend(items.map(part));
                }
                "command_name" | "command_name_expr" | "word" | "string" | "raw_string"
                | "concatenation" => found.push(part(child)),
                _ => {}
            }
        }
        found
    }

    fn source(&self, node: Node) -> String {
        let parent = node.parent();
        let parent = parent.filter(|parent| parent.kind() == "redirected_statement");
        js_trim(&self.text(parent.unwrap_or(node))).to_owned()
    }

    fn path_arguments<'p>(&self, parts: &'p [Part]) -> Vec<&'p str> {
        let is_chmod = parts.first().is_some_and(|part| part.text == "chmod");
        let rest = parts.iter().skip(1);
        if !self.powershell {
            let rest = rest.map(|part| part.text.as_str()).filter(|text| {
                !text.starts_with('-')
                    && !(self.cmd && text.starts_with('/'))
                    && !(is_chmod && text.starts_with('+'))
            });
            return rest.collect();
        }
        let mut found = Vec::new();
        let mut is_value = false;
        for part in rest {
            if !is_value && part.kind == "command_parameter" {
                let flag = part.text.to_lowercase();
                if !SWITCHES.contains(&flag.as_str()) {
                    is_value = PATH_FLAGS.contains(&flag.as_str());
                }
                continue;
            }
            found.push(part.text.as_str());
            is_value = false;
        }
        found
    }

    fn automatic(&self, found: &Captures, text: &str) -> String {
        let end = found.get(0).map_or(0, |found| found.end());
        if !matches!(text.as_bytes().get(end), None | Some(b'/' | b'\\')) {
            return found[0].to_owned();
        }
        match found[1].to_uppercase().as_str() {
            "HOME" => home_folder(),
            "PWD" => self.cwd.to_owned(),
            _ => paths::parent_of(self.shell),
        }
    }

    fn expand(&self, text: &str) -> String {
        let text = BRACED.replace_all(unquote(text), variable);
        let text = PLAIN.replace_all(&text, variable).into_owned();
        let text = AUTOMATIC.replace_all(&text, |found: &Captures| self.automatic(found, &text));
        home(&text)
    }

    fn path(&self, argument: &str) -> Option<String> {
        let text = if self.powershell {
            self.expand(argument)
        } else {
            home(unquote(argument))
        };
        let end = text.find(['?', '*', '[']).unwrap_or(text.len());
        let file = &text[..end];
        if file.is_empty() || is_dynamic(file, self.powershell) {
            return None;
        }
        let file = if self.powershell {
            provided(file).filter(|file| !file.is_empty())?
        } else {
            file
        };
        Some(resolve(self.cwd, file, self.shell))
    }
}

pub fn resolve(root: &str, path: &str, shell: &str) -> String {
    if cfg!(windows) {
        let posix = matches!(name(shell).as_str(), "bash" | "dash" | "ksh" | "sh" | "zsh");
        if posix && path.starts_with('/') && windows_path(path) == path {
            if let Some(file) = from_posix_shell(shell, path) {
                return file;
            }
        }
    }
    let resolved = paths::resolve(root, &windows_path(path));
    paths::system_path(&resolved)
}

fn from_posix_shell(shell: &str, path: &str) -> Option<String> {
    let mut command = std::process::Command::new(shell);
    command.args(["-lc", "cygpath -w -- \"$1\"", "_", path]);
    crate::process::hide_window(&mut command);
    let output = command.output().ok()?;
    let output = String::from_utf8_lossy(&output.stdout).into_owned();
    let file = js_trim(output.lines().next()?);
    (!file.is_empty()).then(|| paths::system_path(file))
}

pub fn scan(command: &str, cwd: &str, shell: &str, folder: &Folder) -> Result<Scan, String> {
    let kind = name(shell);
    let powershell = is_powershell(&kind);
    let units: Vec<u16> = command.encode_utf16().collect();
    let reader = Reader {
        units: &units,
        shell,
        cwd,
        powershell,
        cmd: kind == "cmd",
    };
    let tree = parse(&units, powershell)?;
    let mut scan = Scan::default();
    for node in commands(&tree) {
        let parts = reader.parts(node);
        let words: Vec<_> = parts.iter().map(|part| part.text.as_str()).collect();
        let first = words.first().map(|word| {
            if powershell || reader.cmd {
                word.to_lowercase()
            } else {
                (*word).to_owned()
            }
        });
        let first = first.as_deref().unwrap_or_default();
        let is_change = CHANGES_FOLDER.contains(&first);
        let touches = is_change
            || TOUCHES_FILES.contains(&first)
            || (reader.cmd && CMD_TOUCHES_FILES.contains(&first));
        if touches {
            for argument in reader.path_arguments(&parts) {
                let Some(path) = reader.path(argument) else {
                    continue;
                };
                if folder.has(&path) {
                    continue;
                }
                let outside = if Path::new(&path).is_dir() {
                    path
                } else {
                    paths::parent_of(&path)
                };
                add(&mut scan.folders, outside);
            }
        }
        if !words.is_empty() && !is_change {
            add(&mut scan.patterns, reader.source(node));
            add(&mut scan.always, arity::prefix(&words).join(" ") + " *");
        }
    }
    Ok(scan)
}
