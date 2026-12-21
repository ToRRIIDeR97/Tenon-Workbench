use crate::json::is_js_space;
use crate::yaml::dump::{self, Error as DumpError, Item, Shape};
use crate::yaml::load::{load as load_graph, Error as LoadError};
use crate::yaml::value::{Graph, Node, Object, Text, Value};

pub const MAX_LENGTH: usize = 64 * 1024;
pub const MAX_ALIASES: usize = 25;
pub const MAX_NESTING: usize = 8000;
pub const MAX_DUMP_NESTING: usize = 10_100;
const INLINE_NESTING: usize = 512;
const DEEP_STACK: usize = 64 << 20;

const DASH: u16 = b'-' as u16;
const NEWLINE: u16 = b'\n' as u16;
const RETURN: u16 = b'\r' as u16;
const BOM: u16 = 0xFEFF;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    Rejected(&'static str),
    Yaml(Vec<u16>),
    Engine(Vec<u16>),
    Shape(Vec<u16>),
    Json(usize, usize),
    Depth,
}

pub struct Parsed {
    pub data: String,
    pub content: usize,
}

fn space(unit: u16) -> bool {
    if unit < 0x80 {
        return matches!(unit, 0x09..=0x0D | 0x20);
    }
    char::from_u32(unit as u32).is_some_and(is_js_space)
}

fn line_terminator(unit: u16) -> bool {
    matches!(unit, 0x0A | 0x0D | 0x2028 | 0x2029)
}

fn find(haystack: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if from > haystack.len() {
        return None;
    }
    haystack[from..]
        .windows(needle.len())
        .position(|window| window == needle)
        .map(|at| at + from)
}

fn starts_with_dashes(text: &[u16]) -> bool {
    text.starts_with(&[DASH, DASH, DASH])
}

fn block_length(source: &[u16]) -> usize {
    if !starts_with_dashes(source) {
        return 0;
    }
    find(source, &[NEWLINE, DASH, DASH, DASH], 3).unwrap_or(source.len())
}

fn alias_name(unit: u16) -> bool {
    unit < 0x80 && ((unit as u8).is_ascii_alphanumeric() || unit == b'_' as u16 || unit == DASH)
}

pub fn count_aliases(block: &[u16]) -> usize {
    let star = b'*' as u16;
    let mut count = 0;
    let mut at = 0;
    let name_end = |from: usize| {
        let mut end = from;
        while end < block.len() && alias_name(block[end]) {
            end += 1;
        }
        end
    };
    while at < block.len() {
        let line_start = at == 0 || line_terminator(block[at - 1]);
        if line_start && block[at] == star {
            let end = name_end(at + 1);
            if end > at + 1 {
                count += 1;
                at = end;
                continue;
            }
        }
        let before = block[at];
        if (space(before) || matches!(before, 0x2C | 0x5B | 0x5D | 0x7B | 0x7D | 0x3A))
            && block.get(at + 1) == Some(&star)
        {
            let end = name_end(at + 2);
            if end > at + 2 {
                count += 1;
                at = end;
                continue;
            }
        }
        at += 1;
    }
    count
}

fn only_comments(matter: &[u16]) -> bool {
    let hash = b'#' as u16;
    let mut covered = vec![false; matter.len()];
    let mut at = 0;
    while at < matter.len() {
        let line_start = at == 0 || line_terminator(matter[at - 1]);
        if line_start {
            let mut next = at;
            while next < matter.len() && space(matter[next]) {
                next += 1;
            }
            if matter.get(next) == Some(&hash)
                && matter.get(next + 1).is_some_and(|unit| *unit != NEWLINE)
            {
                let mut end = next + 1;
                while end < matter.len() && matter[end] != NEWLINE {
                    end += 1;
                }
                covered[at..end].iter_mut().for_each(|flag| *flag = true);
                at = end;
                continue;
            }
        }
        at += 1;
    }
    matter
        .iter()
        .zip(covered)
        .all(|(unit, removed)| removed || space(*unit))
}

fn language_end(text: &[u16]) -> Option<usize> {
    (0..text.len()).find(|at| {
        text[*at] == NEWLINE || (text[*at] == RETURN && text.get(at + 1) == Some(&NEWLINE))
    })
}

fn trim(text: &[u16]) -> &[u16] {
    let start = text
        .iter()
        .position(|unit| !space(*unit))
        .unwrap_or(text.len());
    let end = text
        .iter()
        .rposition(|unit| !space(*unit))
        .map_or(start, |last| last + 1);
    &text[start..end]
}

enum Engine {
    Yaml,
    Json,
    JavaScript,
    Inherited,
}

fn engine(name: &str) -> Option<Engine> {
    let pick = |name: &str| match name {
        "yaml" => Some(Engine::Yaml),
        "json" => Some(Engine::Json),
        "javascript" => Some(Engine::JavaScript),
        "__proto__" => Some(Engine::Inherited),
        _ => None,
    };
    pick(name).or_else(|| match name.to_lowercase().as_str() {
        "js" | "javascript" => Some(Engine::JavaScript),
        "yaml" | "yml" => Some(Engine::Yaml),
        _ => None,
    })
}

fn nesting_bound(matter: &[u16]) -> usize {
    matter
        .iter()
        .filter(|unit| matches!(**unit, 0x2D | 0x3A | 0x3F | 0x5B | 0x7B))
        .count()
}

fn on_deep_stack<T: Send>(run: impl FnOnce() -> T + Send) -> Option<T> {
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .stack_size(DEEP_STACK)
            .spawn_scoped(scope, run)
            .ok()?
            .join()
            .ok()
    })
}

fn load_yaml(matter: &[u16]) -> Result<(Value, Graph), Failure> {
    let failure = |error| match error {
        LoadError::Yaml(message) => Failure::Yaml(message),
        LoadError::Depth => Failure::Depth,
    };
    if nesting_bound(matter) <= INLINE_NESTING {
        match load_graph(matter, Graph::default(), INLINE_NESTING + 2) {
            Err(LoadError::Depth) => {}
            other => return other.map_err(failure),
        }
    }
    on_deep_stack(|| load_graph(matter, Graph::default(), MAX_NESTING))
        .ok_or(Failure::Depth)?
        .map_err(failure)
}

fn load_json(matter: &[u16]) -> Option<(Value, Graph)> {
    let run = || {
        let mut graph = Graph::default();
        let value = Json {
            text: matter,
            at: 0,
            graph: &mut graph,
        }
        .document()
        .ok()?;
        Some((value, graph))
    };
    if nesting_bound(matter) <= INLINE_NESTING {
        return run();
    }
    on_deep_stack(run)?
}

fn offset(source: &[u16], part: &[u16]) -> usize {
    (part.as_ptr() as usize - source.as_ptr() as usize) / std::mem::size_of::<u16>()
}

fn empty_object(graph: &mut Graph) -> Value {
    graph.add(Node::Object(Object::default()))
}

pub struct Loaded {
    pub data: Value,
    pub graph: Graph,
    pub content: usize,
}

pub fn parse(source: &[u16]) -> Result<Parsed, Failure> {
    let loaded = load(source)?;
    Ok(Parsed {
        data: loaded.graph.encode(&loaded.data),
        content: loaded.content,
    })
}

pub fn load(source: &[u16]) -> Result<Loaded, Failure> {
    let normalized = source.strip_prefix(&[BOM]).unwrap_or(source);
    let length = block_length(normalized);
    if length > MAX_LENGTH {
        return Err(Failure::Rejected("too_large"));
    }
    if length > 0 && count_aliases(&normalized[..length]) > MAX_ALIASES {
        return Err(Failure::Rejected("too_many_aliases"));
    }
    let mut graph = Graph::default();
    if normalized.is_empty() {
        let data = empty_object(&mut graph);
        return Ok(Loaded {
            data,
            graph,
            content: source.len(),
        });
    }
    let content = normalized.strip_prefix(&[BOM]).unwrap_or(normalized);
    if !starts_with_dashes(content) || content.get(3) == Some(&DASH) {
        let data = empty_object(&mut graph);
        return Ok(Loaded {
            data,
            graph,
            content: offset(source, content),
        });
    }
    let mut text = &content[3..];
    let total = text.len();
    let raw = match language_end(text) {
        Some(end) => &text[..end],
        None => &text[..total.saturating_sub(1)],
    };
    let name = trim(raw);
    let language: Vec<u16> = if name.is_empty() {
        "yaml".encode_utf16().collect()
    } else {
        name.to_vec()
    };
    if !name.is_empty() {
        text = &text[raw.len()..];
    }
    let close = find(text, &[NEWLINE, DASH, DASH, DASH], 0).unwrap_or(total);
    let matter = &text[..close.min(text.len())];
    let data = if only_comments(matter) {
        empty_object(&mut graph)
    } else {
        let name = String::from_utf16_lossy(&language);
        let quoted = |before: &str, after: &str| {
            let mut text: Vec<u16> = before.encode_utf16().collect();
            text.extend_from_slice(&language);
            text.extend(after.encode_utf16());
            text
        };
        match engine(&name) {
            Some(Engine::Yaml) => {
                let (value, loaded) = load_yaml(matter)?;
                graph = loaded;
                value
            }
            Some(Engine::Json) => {
                let start = offset(source, matter);
                let (value, loaded) =
                    load_json(matter).ok_or(Failure::Json(start, start + matter.len()))?;
                graph = loaded;
                value
            }
            Some(Engine::JavaScript) => return Err(Failure::Rejected("javascript_disabled")),
            Some(Engine::Inherited) => {
                return Err(Failure::Shape(quoted(
                    "expected \"",
                    ".parse\" to be a function",
                )))
            }
            None => {
                return Err(Failure::Engine(quoted(
                    "gray-matter engine \"",
                    "\" is not registered",
                )))
            }
        }
    };
    let data = match data {
        Value::Null | Value::Undefined => empty_object(&mut graph),
        other => other,
    };
    let body = if close == total {
        source.len()
    } else {
        let mut rest = &text[close + 4..];
        if rest.first() == Some(&RETURN) {
            rest = &rest[1..];
        }
        if rest.first() == Some(&NEWLINE) {
            rest = &rest[1..];
        }
        offset(source, rest)
    };
    Ok(Loaded {
        data,
        graph,
        content: body,
    })
}

struct Json<'a> {
    text: &'a [u16],
    at: usize,
    graph: &'a mut Graph,
}

impl Json<'_> {
    fn fail<T>(&self) -> Result<T, Failure> {
        Err(Failure::Json(self.at, self.at))
    }

    fn skip(&mut self) {
        while matches!(self.text.get(self.at), Some(0x09 | 0x0A | 0x0D | 0x20)) {
            self.at += 1;
        }
    }

    fn document(mut self) -> Result<Value, Failure> {
        self.skip();
        let value = self.value()?;
        self.skip();
        if self.at != self.text.len() {
            return self.fail();
        }
        Ok(value)
    }

    fn literal(&mut self, word: &str, value: Value) -> Result<Value, Failure> {
        let units: Vec<u16> = word.encode_utf16().collect();
        if self.text[self.at..].starts_with(&units) {
            self.at += units.len();
            return Ok(value);
        }
        self.fail()
    }

    fn value(&mut self) -> Result<Value, Failure> {
        match self.text.get(self.at).copied() {
            Some(0x7B) => self.object(),
            Some(0x5B) => self.array(),
            Some(0x22) => Ok(Value::String(Text::units(&self.string()?))),
            Some(0x74) => self.literal("true", Value::Bool(true)),
            Some(0x66) => self.literal("false", Value::Bool(false)),
            Some(0x6E) => self.literal("null", Value::Null),
            Some(0x2D | 0x30..=0x39) => self.number(),
            _ => self.fail(),
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.at;
        while matches!(self.text.get(self.at), Some(0x30..=0x39)) {
            self.at += 1;
        }
        self.at - start
    }

    fn number(&mut self) -> Result<Value, Failure> {
        let start = self.at;
        if self.text.get(self.at) == Some(&0x2D) {
            self.at += 1;
        }
        match self.text.get(self.at) {
            Some(0x30) => self.at += 1,
            Some(0x31..=0x39) => {
                self.digits();
            }
            _ => return self.fail(),
        }
        if self.text.get(self.at) == Some(&0x2E) {
            self.at += 1;
            if self.digits() == 0 {
                return self.fail();
            }
        }
        if matches!(self.text.get(self.at), Some(0x65 | 0x45)) {
            self.at += 1;
            if matches!(self.text.get(self.at), Some(0x2B | 0x2D)) {
                self.at += 1;
            }
            if self.digits() == 0 {
                return self.fail();
            }
        }
        let literal: String = self.text[start..self.at]
            .iter()
            .map(|unit| *unit as u8 as char)
            .collect();
        Ok(Value::Number(literal.parse().unwrap_or(f64::NAN)))
    }

    fn string(&mut self) -> Result<Vec<u16>, Failure> {
        self.at += 1;
        let mut out = Vec::new();
        loop {
            let Some(unit) = self.text.get(self.at).copied() else {
                return self.fail();
            };
            self.at += 1;
            match unit {
                0x22 => return Ok(out),
                0x5C => {
                    let Some(escape) = self.text.get(self.at).copied() else {
                        return self.fail();
                    };
                    self.at += 1;
                    match escape {
                        0x22 | 0x5C | 0x2F => out.push(escape),
                        0x62 => out.push(0x08),
                        0x66 => out.push(0x0C),
                        0x6E => out.push(0x0A),
                        0x72 => out.push(0x0D),
                        0x74 => out.push(0x09),
                        0x75 => {
                            let mut code: u32 = 0;
                            for _ in 0..4 {
                                let digit = self
                                    .text
                                    .get(self.at)
                                    .and_then(|unit| char::from_u32(*unit as u32))
                                    .and_then(|c| c.to_digit(16));
                                let Some(digit) = digit else {
                                    return self.fail();
                                };
                                code = code * 16 + digit;
                                self.at += 1;
                            }
                            out.push(code as u16);
                        }
                        _ => return self.fail(),
                    }
                }
                unit if unit < 0x20 => return self.fail(),
                unit => out.push(unit),
            }
        }
    }

    fn array(&mut self) -> Result<Value, Failure> {
        self.at += 1;
        let mut items = Vec::new();
        self.skip();
        if self.text.get(self.at) == Some(&0x5D) {
            self.at += 1;
            return Ok(self.graph.add(Node::Array(items)));
        }
        loop {
            self.skip();
            items.push(self.value()?);
            self.skip();
            match self.text.get(self.at) {
                Some(0x2C) => self.at += 1,
                Some(0x5D) => {
                    self.at += 1;
                    return Ok(self.graph.add(Node::Array(items)));
                }
                _ => return self.fail(),
            }
        }
    }

    fn object(&mut self) -> Result<Value, Failure> {
        self.at += 1;
        let mut object = Object::default();
        self.skip();
        if self.text.get(self.at) == Some(&0x7D) {
            self.at += 1;
            return Ok(self.graph.add(Node::Object(object)));
        }
        loop {
            self.skip();
            if self.text.get(self.at) != Some(&0x22) {
                return self.fail();
            }
            let key = self.string()?;
            self.skip();
            if self.text.get(self.at) != Some(&0x3A) {
                return self.fail();
            }
            self.at += 1;
            self.skip();
            let value = self.value()?;
            object.set(Text::units(&key), value);
            self.skip();
            match self.text.get(self.at) {
                Some(0x2C) => self.at += 1,
                Some(0x7D) => {
                    self.at += 1;
                    return Ok(self.graph.add(Node::Object(object)));
                }
                _ => return self.fail(),
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriteFailure {
    Kind(Vec<u16>),
    InvalidDate,
    Depth,
    Input,
}

pub fn stringify(encoded: &[u16]) -> Result<Vec<u16>, WriteFailure> {
    let (nodes, root) = dump::decode(encoded).ok_or(WriteFailure::Input)?;
    write(&nodes, &root)
}

pub fn write(nodes: &[Shape], root: &Item) -> Result<Vec<u16>, WriteFailure> {
    let run = |max_depth| dump::dump(nodes, root, max_depth);
    let inline = (nodes.len() <= INLINE_NESTING)
        .then(|| run(INLINE_NESTING + 2))
        .filter(|result| *result != Err(DumpError::Depth));
    let dumped = match inline {
        Some(result) => result,
        None => on_deep_stack(|| run(MAX_DUMP_NESTING)).ok_or(WriteFailure::Depth)?,
    };
    let dumped = dumped.map_err(|error| match error {
        DumpError::Kind(kind) => {
            let mut message: Vec<u16> = "unacceptable kind of an object to dump "
                .encode_utf16()
                .collect();
            message.extend(kind);
            WriteFailure::Kind(message)
        }
        DumpError::InvalidDate => WriteFailure::InvalidDate,
        DumpError::Depth => WriteFailure::Depth,
    })?;
    let matter = trim(&dumped);
    if matter == [0x7B, 0x7D] {
        return Ok(Vec::new());
    }
    let mut out = Vec::with_capacity(matter.len() + 9);
    out.extend_from_slice(&[DASH, DASH, DASH, NEWLINE]);
    out.extend_from_slice(matter);
    if out.last() != Some(&NEWLINE) {
        out.push(NEWLINE);
    }
    out.extend_from_slice(&[DASH, DASH, DASH, NEWLINE]);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn units(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    fn parsed(source: &str) -> (String, String) {
        let source = units(source);
        let parsed = parse(&source).unwrap();
        (
            parsed.data,
            String::from_utf16(&source[parsed.content..]).unwrap(),
        )
    }

    fn failure(source: &str) -> Failure {
        parse(&units(source)).err().unwrap()
    }

    fn message(failure: Failure) -> String {
        match failure {
            Failure::Yaml(text) | Failure::Engine(text) | Failure::Shape(text) => {
                String::from_utf16(&text).unwrap()
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn encodes_values_as_a_graph() {
        let (data, content) =
            parsed("---\ntitle: Plan\ntags: [a, 2]\nwhen: 2024-01-02\nnone: ~\n---\nbody\n");
        assert_eq!(
            data,
            r#"[[0],["o","title","Plan","tags",[1],"when",[2],"none",null],["a","a",2],["d",1704153600000]]"#
        );
        assert_eq!(content, "body\n");
    }

    #[test]
    fn keeps_shared_and_cyclic_nodes() {
        let (data, _) = parsed("---\na: &x [1]\nb: *x\nc: &c {self: *c}\n---\n");
        assert_eq!(
            data,
            r#"[[0],["o","a",[1],"b",[1],"c",[2]],["a",1],["o","self",[2]]]"#
        );
    }

    #[test]
    fn leaves_documents_without_front_matter_alone() {
        assert_eq!(parsed(""), ("[[0],[\"o\"]]".into(), "".into()));
        assert_eq!(
            parsed("\u{FEFF}plain\n"),
            ("[[0],[\"o\"]]".into(), "plain\n".into())
        );
        assert_eq!(parsed("----\nx\n").1, "----\nx\n");
        assert_eq!(parsed("---\n# only\n---\r\nbody").1, "body");
    }

    #[test]
    fn rejects_guarded_input() {
        assert_eq!(
            failure("---js\n{}\n---\n"),
            Failure::Rejected("javascript_disabled")
        );
        assert_eq!(
            failure(&format!("---\na: {}\n---\n", "x".repeat(MAX_LENGTH))),
            Failure::Rejected("too_large")
        );
        let aliases = (0..26)
            .map(|index| format!("k{index}: *a"))
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(
            failure(&format!("---\nb: &a 1\n{aliases}\n---\n")),
            Failure::Rejected("too_many_aliases")
        );
    }

    #[test]
    fn reports_errors_like_js_yaml() {
        assert_eq!(
            message(failure("---\na: 1\na: 2\n---\n")),
            "duplicated mapping key at line 3, column 1:\n    a: 2\n    ^"
        );
        assert_eq!(
            message(failure("---\nx: *nope\n---\n")),
            "unidentified alias \"nope\" at line 2, column 9:\n    x: *nope\n            ^"
        );
        assert_eq!(message(failure("---\nx: !!map [1]\n---\n")), "unknown tag !<tag:yaml.org,2002:map> at line 2, column 13:\n    x: !!map [1]\n                ^");
        assert_eq!(
            message(failure("---toml\nx = 1\n---\n")),
            "gray-matter engine \"toml\" is not registered"
        );
        assert_eq!(
            message(failure("---__proto__\nx\n---\n")),
            "expected \"__proto__.parse\" to be a function"
        );
    }

    #[test]
    fn points_json_failures_at_the_block() {
        let source = "---json\n{bad}\n---\n";
        let Failure::Json(start, end) = failure(source) else {
            panic!()
        };
        assert_eq!(&source[start..end], "\n{bad}");
        assert_eq!(
            parsed("---json\n{\"a\": [1, -0]}\n---\nx").0,
            r#"[[0],["o","a",[1]],["a",1,["n","-0"]]]"#
        );
    }

    #[test]
    fn survives_deep_nesting() {
        let deep = |open: &str, close: &str, depth: usize| {
            format!("{}{}", open.repeat(depth), close.repeat(depth))
        };
        assert_eq!(
            failure(&format!("---\nx: {}\n---\n", deep("[", "]", 20_000))),
            Failure::Depth
        );
        assert!(
            parsed(&format!("---\nx: {}\n---\n", deep("[", "]", 5_000)))
                .0
                .len()
                > 5_000
        );
        assert!(
            parsed(&format!("---json\n{}\n---\n", deep("[", "]", 30_000)))
                .0
                .len()
                > 30_000
        );
    }

    fn written(encoded: &str) -> Result<String, WriteFailure> {
        stringify(&units(encoded)).map(|out| String::from_utf16(&out).unwrap())
    }

    #[test]
    fn writes_front_matter_like_gray_matter() {
        assert_eq!(
            written(r#"[[0],["o","title","T","n",1]]"#).unwrap(),
            "---\ntitle: T\n'n': 1\n---\n"
        );
        assert_eq!(written(r#"[[0],["o"]]"#).unwrap(), "");
        assert_eq!(
            written(
                r#"[[0],["o","a",[1],"b",[1],"at",[2],"raw",[3],"on","yes","text","a\nb\n"],["a",1],["d",0],["b",104,105]]"#
            )
            .unwrap(),
            "---\na: &ref_0\n  - 1\nb: *ref_0\nat: 1970-01-01T00:00:00.000Z\nraw: !<tag:yaml.org,2002:binary> aGk=\n'on': 'yes'\ntext: |\n  a\n  b\n---\n"
        );
    }

    #[test]
    fn writes_boxed_values_the_way_js_yaml_does() {
        assert_eq!(
            written(r#"[[0],["o","t",[1],"n",[2],"i",[3],"s",[4],"l",[5]],["B"],["N",0],["N",["n","Infinity"]],["S","yes"],["S","\n"]]"#).unwrap(),
            "---\nt: true\n'n': 0\ni: Infinity\ns: yes\nl: |\n---\n"
        );
    }

    #[test]
    fn refuses_values_js_yaml_cannot_dump() {
        assert_eq!(
            written(r#"[[0],["o","f",["x","[object Function]"]]]"#),
            Err(WriteFailure::Kind(units(
                "unacceptable kind of an object to dump [object Function]"
            )))
        );
        assert_eq!(
            written(r#"[[0],["o","d",[1]],["d",null]]"#),
            Err(WriteFailure::InvalidDate)
        );
        assert_eq!(written("[0"), Err(WriteFailure::Input));
        let depth = 20_000;
        let nodes = (1..=depth)
            .map(|id| format!(r#"["a",[{}]]"#, id + 1))
            .collect::<Vec<_>>()
            .join(",");
        assert_eq!(
            written(&format!(r#"[[0],["o","b",[1]],{nodes},["a"]]"#)),
            Err(WriteFailure::Depth)
        );
    }
}
