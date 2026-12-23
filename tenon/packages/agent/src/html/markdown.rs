use tenon_engine::json::{is_js_space, js_number, js_trim};

use super::tree::{parse, Id, Kind, Tree};

const ROOT: &str = "turndown-root";
const MAX_DEPTH: usize = 2000;
const STACK_BYTES: usize = 32 * 1024 * 1024;
const BLOCKS: &str = " address article aside audio blockquote body canvas center dd dir div dl dt fieldset figcaption figure footer form frameset h1 h2 h3 h4 h5 h6 header hgroup hr html isindex li main menu nav noframes noscript ol output p pre section table tbody td tfoot th thead tr ul ";
const VOIDS: &str =
    " area base br col command embed hr img input keygen link meta param source track wbr ";
const MEANINGFUL: &str = " a table thead tbody tfoot th td iframe script audio video ";
const REMOVED: &str = " script style meta link ";

fn listed(list: &str, name: &str) -> bool {
    let spaced = |at: usize| list.as_bytes().get(at) == Some(&b' ');
    !name.is_empty()
        && list
            .match_indices(name)
            .any(|(at, _)| at > 0 && spaced(at - 1) && spaced(at + name.len()))
}

fn is_ascii_space(letter: char) -> bool {
    matches!(letter, ' ' | '\t' | '\r' | '\n')
}

fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let digits = text.bytes().take_while(u8::is_ascii_digit).count();
    let hashes = text.bytes().take_while(|byte| *byte == b'#').count();
    let mut rest = text;
    let heading = (1..=6).contains(&hashes) && text[hashes..].starts_with(' ');
    let marked =
        text.starts_with(['-', '=', '>']) || text.starts_with("+ ") || text.starts_with("~~~");
    if heading || marked {
        out.push('\\');
    } else if digits > 0 && text[digits..].starts_with(". ") {
        out += &text[..digits];
        out.push('\\');
        rest = &text[digits..];
    }
    for letter in rest.chars() {
        if matches!(letter, '\\' | '*' | '`' | '[' | ']' | '_') {
            out.push('\\');
        }
        out.push(letter);
    }
    out
}

fn clean_attribute(value: Option<&str>) -> String {
    let mut out = String::new();
    let mut rest = value.unwrap_or_default();
    while let Some(at) = rest.find('\n') {
        out += &rest[..=at];
        rest = rest[at..].trim_start_matches(is_js_space);
    }
    out + rest
}

fn escape_destination(link: &str) -> String {
    let mut out = String::new();
    for letter in link.chars() {
        if matches!(letter, '<' | '>' | '(' | ')') {
            out.push('\\');
        }
        out.push(letter);
    }
    if out.contains(' ') {
        format!("<{out}>")
    } else {
        out
    }
}

fn title_part(title: Option<&str>) -> String {
    let title = clean_attribute(title);
    if title.is_empty() {
        return title;
    }
    format!(" \"{}\"", title.replace('"', "\\\""))
}

fn quote(content: &str) -> String {
    let content = content.trim_matches('\n');
    let mut out = String::from("> ");
    for letter in content.chars() {
        out.push(letter);
        if matches!(letter, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
            out += "> ";
        }
    }
    out
}

fn runs(text: &str) -> impl Iterator<Item = &str> {
    text.split(|letter| letter != '`')
        .filter(|run| !run.is_empty())
}

fn inline_code(content: &str) -> String {
    if content.is_empty() {
        return String::new();
    }
    let content = content.replace("\r\n", " ").replace(['\r', '\n'], " ");
    let padded = content.starts_with(' ')
        && content.ends_with(' ')
        && content.contains(|letter| letter != ' ')
        && content.matches(['\u{2028}', '\u{2029}']).count() <= 1;
    let ticked = content.starts_with('`') || content.ends_with('`');
    let space = if padded || ticked { " " } else { "" };
    let mut size = 1;
    while runs(&content).any(|run| run.len() == size) {
        size += 1;
    }
    let fence = "`".repeat(size);
    format!("{fence}{space}{content}{space}{fence}")
}

fn language(class: &str) -> &str {
    let mut names = class.match_indices("language-").map(|(at, found)| {
        let rest = &class[at + found.len()..];
        &rest[..rest.find(is_js_space).unwrap_or(rest.len())]
    });
    names.find(|name| !name.is_empty()).unwrap_or_default()
}

fn code_block(code: &str, class: &str) -> String {
    let lines = code.split(['\n', '\r', '\u{2028}', '\u{2029}']);
    let longest = lines.map(|line| line.bytes().take_while(|byte| *byte == b'`').count());
    let size = longest.max().map_or(3, |longest| (longest + 1).max(3));
    let fence = "`".repeat(size);
    let code = code.strip_suffix('\n').unwrap_or(code);
    format!("\n\n{fence}{}\n{code}\n{fence}\n\n", language(class))
}

fn join(out: &mut String, added: &str) {
    let kept = out.trim_end_matches('\n').len();
    let rest = added.trim_start_matches('\n');
    let lines = (out.len() - kept).max(added.len() - rest.len()).min(2);
    out.truncate(kept);
    out.push_str(&"\n\n"[..lines]);
    out.push_str(rest);
}

#[derive(Clone, Copy, Default)]
struct Facts {
    spaces_only: bool,
    has_void: bool,
    has_meaningful: bool,
}

struct Page {
    tree: Tree,
    facts: Vec<Facts>,
}

impl Tree {
    fn is_block(&self, id: Id) -> bool {
        listed(BLOCKS, self.html_name(id))
    }

    fn after(&self, previous: Option<Id>, current: Id) -> Option<Id> {
        let node = &self.nodes[current];
        let up = previous.is_some_and(|previous| self.nodes[previous].parent == Some(current));
        if up || self.html_name(current) == "pre" {
            return node.next.or(node.parent);
        }
        node.first.or(node.next).or(node.parent)
    }

    fn drop_node(&mut self, id: Id) -> Option<Id> {
        let next = self.nodes[id].next.or(self.nodes[id].parent);
        self.detach(id);
        next
    }

    fn trim_end(&mut self, id: Option<Id>) {
        if let Some(Kind::Text(text)) = id.map(|id| &mut self.nodes[id].kind) {
            if text.ends_with(' ') {
                text.pop();
            }
        }
    }

    fn collapse(&mut self, root: Id) {
        if self.nodes[root].first.is_none() {
            return;
        }
        let mut last_text: Option<Id> = None;
        let mut keep_leading = false;
        let mut previous = None;
        let mut next = self.after(None, root);
        while let Some(id) = next.filter(|id| *id != root) {
            match &self.nodes[id].kind {
                Kind::Text(text) => {
                    let mut short = String::with_capacity(text.len());
                    for letter in text.chars() {
                        if !is_ascii_space(letter) {
                            short.push(letter);
                        } else if !short.ends_with(' ') {
                            short.push(' ');
                        }
                    }
                    let open = last_text.is_none_or(|last| {
                        matches!(&self.nodes[last].kind, Kind::Text(text) if text.ends_with(' '))
                    });
                    if open && !keep_leading && short.starts_with(' ') {
                        short.remove(0);
                    }
                    if short.is_empty() {
                        next = self.drop_node(id);
                        continue;
                    }
                    self.nodes[id].kind = Kind::Text(short);
                    last_text = Some(id);
                }
                Kind::Element { .. } => {
                    let name = self.html_name(id);
                    if self.is_block(id) || name == "br" {
                        self.trim_end(last_text);
                        last_text = None;
                        keep_leading = false;
                    } else if listed(VOIDS, name) || name == "pre" {
                        last_text = None;
                        keep_leading = true;
                    } else if last_text.is_some() {
                        keep_leading = false;
                    }
                }
                Kind::Other => {
                    next = self.drop_node(id);
                    continue;
                }
            }
            next = self.after(previous, id);
            previous = Some(id);
        }
        self.trim_end(last_text);
        if let Some(id) = last_text {
            if matches!(&self.nodes[id].kind, Kind::Text(text) if text.is_empty()) {
                self.detach(id);
            }
        }
    }
}

impl Page {
    fn learn(&mut self, id: Id) -> Facts {
        let mut facts = Facts {
            spaces_only: match &self.tree.nodes[id].kind {
                Kind::Text(text) => text.chars().all(is_js_space),
                _ => true,
            },
            ..Facts::default()
        };
        let mut next = self.tree.nodes[id].first;
        while let Some(child) = next {
            let below = self.learn(child);
            let name = self.tree.html_name(child);
            facts.spaces_only &= below.spaces_only;
            facts.has_void |= below.has_void || listed(VOIDS, name);
            facts.has_meaningful |= below.has_meaningful || listed(MEANINGFUL, name);
            next = self.tree.nodes[child].next;
        }
        self.facts[id] = facts;
        facts
    }

    fn is_blank(&self, id: Id) -> bool {
        let name = self.tree.html_name(id);
        let facts = self.facts[id];
        facts.spaces_only
            && !facts.has_void
            && !facts.has_meaningful
            && !listed(VOIDS, name)
            && !listed(MEANINGFUL, name)
    }

    fn touches_space(&self, sibling: Option<Id>, before: bool) -> bool {
        let Some(sibling) = sibling.filter(|id| !self.tree.is_block(*id)) else {
            return false;
        };
        let text = self.tree.text(sibling);
        if before {
            text.ends_with(' ')
        } else {
            text.starts_with(' ')
        }
    }

    fn outer_spaces(&self, id: Id) -> (String, String) {
        if self.tree.is_block(id) {
            return Default::default();
        }
        let text = self.tree.text(id);
        let body = text.trim_start_matches(is_js_space);
        let mut leading = &text[..text.len() - body.len()];
        let mut trailing = &body[body.trim_end_matches(is_js_space).len()..];
        let node = &self.tree.nodes[id];
        if leading.starts_with(is_ascii_space) && self.touches_space(node.previous, true) {
            leading = leading.trim_start_matches(is_ascii_space);
        }
        if trailing.ends_with(is_ascii_space) && self.touches_space(node.next, false) {
            trailing = trailing.trim_end_matches(is_ascii_space);
        }
        (leading.to_owned(), trailing.to_owned())
    }

    fn children(&self, id: Id, code: bool) -> String {
        let mut out = String::new();
        for child in self.tree.children(id) {
            match &self.tree.nodes[child].kind {
                Kind::Text(text) if code => join(&mut out, text),
                Kind::Text(text) => join(&mut out, &escape(text)),
                _ => join(&mut out, &self.element(child, code)),
            }
        }
        out
    }

    fn element(&self, id: Id, code: bool) -> String {
        let mut content = self.children(id, code || self.tree.html_name(id) == "code");
        let (leading, trailing) = self.outer_spaces(id);
        if !leading.is_empty() || !trailing.is_empty() {
            content = js_trim(&content).to_owned();
        }
        format!("{leading}{}{trailing}", self.convert(id, content))
    }

    fn item_prefix(&self, id: Id) -> String {
        let Some(parent) = self.tree.nodes[id].parent else {
            return "-   ".into();
        };
        if self.tree.html_name(parent) != "ol" {
            return "-   ".into();
        }
        let elements = self.tree.children(parent);
        let mut elements = elements.filter(|child| self.tree.is_element(*child));
        let index = elements.position(|child| child == id).unwrap_or_default() as f64;
        let start = self.tree.attribute(parent, "start");
        let number = match start.filter(|start| !start.is_empty()) {
            None => index + 1.0,
            Some(start) if js_trim(start).is_empty() => index,
            Some(start) => js_trim(start).parse().unwrap_or(f64::NAN) + index,
        };
        if number.is_nan() {
            return "NaN.  ".into();
        }
        format!("{}.  ", js_number(number))
    }

    fn convert(&self, id: Id, content: String) -> String {
        let tree = &self.tree;
        let block = tree.is_block(id);
        if self.is_blank(id) {
            return if block { "\n\n".into() } else { String::new() };
        }
        let node = &tree.nodes[id];
        let html = tree.html_name(id);
        let lower = tree.name(id).to_ascii_lowercase();
        let wrap = |mark: &str| {
            if js_trim(&content).is_empty() {
                String::new()
            } else {
                format!("{mark}{content}{mark}")
            }
        };
        match lower.as_str() {
            "p" => format!("\n\n{content}\n\n"),
            "br" => "  \n".into(),
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                let level = usize::from(lower.as_bytes()[1] - b'0');
                format!("\n\n{} {content}\n\n", "#".repeat(level))
            }
            "blockquote" => format!("\n\n{}\n\n", quote(&content)),
            "ul" | "ol" => {
                let nested = node.parent.is_some_and(|parent| {
                    let mut rest = std::iter::successors(node.next, |id| tree.nodes[*id].next);
                    tree.html_name(parent) == "li" && !rest.any(|id| tree.is_element(id))
                });
                if nested {
                    format!("\n{content}")
                } else {
                    format!("\n\n{content}\n\n")
                }
            }
            "li" => {
                let prefix = self.item_prefix(id);
                let ending = if content.ends_with('\n') { "\n" } else { "" };
                let content = content.trim_matches('\n').to_owned() + ending;
                let content = content.replace('\n', &format!("\n{}", " ".repeat(prefix.len())));
                let ending = if node.next.is_some() { "\n" } else { "" };
                format!("{prefix}{content}{ending}")
            }
            "hr" => "\n\n---\n\n".into(),
            "em" | "i" => wrap("*"),
            "strong" | "b" => wrap("**"),
            "img" => {
                let source = escape_destination(tree.attribute(id, "src").unwrap_or_default());
                if source.is_empty() {
                    return String::new();
                }
                let label = escape(&clean_attribute(tree.attribute(id, "alt")));
                let title = title_part(tree.attribute(id, "title"));
                format!("![{label}]({source}{title})")
            }
            _ if html == "pre" && node.first.is_some_and(|id| tree.html_name(id) == "code") => {
                let code = node.first.unwrap_or(id);
                let class = tree.attribute(code, "class").unwrap_or_default();
                code_block(&tree.text(code), class)
            }
            _ if html == "a"
                && tree
                    .attribute(id, "href")
                    .is_some_and(|link| !link.is_empty()) =>
            {
                let link = escape_destination(tree.attribute(id, "href").unwrap_or_default());
                format!(
                    "[{content}]({link}{})",
                    title_part(tree.attribute(id, "title"))
                )
            }
            _ if html == "code" => {
                let alone = node.previous.is_none() && node.next.is_none();
                let parent = node.parent.map_or("", |parent| tree.html_name(parent));
                if alone && parent == "pre" {
                    content
                } else {
                    inline_code(&content)
                }
            }
            name if listed(REMOVED, name) => String::new(),
            _ if block => format!("\n\n{content}\n\n"),
            _ => content,
        }
    }
}

fn convert(html: &str) -> Result<String, String> {
    let html = format!("<x-turndown id=\"{ROOT}\">{html}</x-turndown>");
    let tree = parse(&html, MAX_DEPTH);
    let mut tree = tree.ok_or("The page is nested too deeply to convert")?;
    let root = (0..tree.nodes.len()).find(|id| {
        let top = std::iter::successors(Some(*id), |id| tree.nodes[*id].parent).last();
        tree.attribute(*id, "id") == Some(ROOT) && top == Some(0)
    });
    let Some(root) = root else {
        return Err("The page has no content to convert".into());
    };
    tree.collapse(root);
    let facts = vec![Facts::default(); tree.nodes.len()];
    let mut page = Page { tree, facts };
    page.learn(root);
    let out = page.children(root, false);
    let out = out.trim_start_matches(['\t', '\r', '\n']);
    Ok(out.trim_end_matches(is_js_space).to_owned())
}

pub fn to_markdown(html: &str) -> Result<String, String> {
    if html.is_empty() {
        return Ok(String::new());
    }
    std::thread::scope(|scope| {
        let worker = std::thread::Builder::new().stack_size(STACK_BYTES);
        let worker = worker.spawn_scoped(scope, || convert(html));
        let worker = worker.map_err(|error| error.to_string())?;
        let failed = |_| Err("The page couldn't be converted to Markdown".to_owned());
        worker.join().unwrap_or_else(failed)
    })
}
