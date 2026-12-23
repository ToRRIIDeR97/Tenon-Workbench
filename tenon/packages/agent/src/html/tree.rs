use std::borrow::Cow;
use std::cell::RefCell;
use std::rc::Rc;

use html5ever::interface::{ElemName, ElementFlags, NodeOrText, QuirksMode, TreeSink};
use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::tree_builder::TreeBuilderOpts;
use html5ever::{ns, parse_document, Attribute, LocalName, Namespace, ParseOpts, QualName};

const CHUNK_BYTES: usize = 8 * 1024;

pub type Id = usize;

#[derive(Debug)]
pub enum Kind {
    Element {
        name: Rc<QualName>,
        attributes: Vec<Attribute>,
        contents: Option<Id>,
    },
    Text(String),
    Other,
}

#[derive(Debug)]
pub struct Node {
    pub kind: Kind,
    depth: usize,
    pub parent: Option<Id>,
    pub previous: Option<Id>,
    pub next: Option<Id>,
    pub first: Option<Id>,
    pub last: Option<Id>,
}

#[derive(Default)]
pub struct Tree {
    pub nodes: Vec<Node>,
    deepest: usize,
}

impl Tree {
    fn add(&mut self, kind: Kind) -> Id {
        self.nodes.push(Node {
            kind,
            depth: 0,
            parent: None,
            previous: None,
            next: None,
            first: None,
            last: None,
        });
        self.nodes.len() - 1
    }

    pub fn detach(&mut self, id: Id) {
        let node = &mut self.nodes[id];
        let (parent, previous, next) = (node.parent.take(), node.previous.take(), node.next.take());
        match (previous, parent) {
            (Some(previous), _) => self.nodes[previous].next = next,
            (None, Some(parent)) => self.nodes[parent].first = next,
            (None, None) => {}
        }
        match (next, parent) {
            (Some(next), _) => self.nodes[next].previous = previous,
            (None, Some(parent)) => self.nodes[parent].last = previous,
            (None, None) => {}
        }
    }

    fn insert(&mut self, parent: Id, before: Option<Id>, id: Id) {
        self.detach(id);
        let previous = match before {
            Some(before) => self.nodes[before].previous.replace(id),
            None => self.nodes[parent].last.replace(id),
        };
        match previous {
            Some(previous) => self.nodes[previous].next = Some(id),
            None => self.nodes[parent].first = Some(id),
        }
        let depth = self.nodes[parent].depth + 1;
        self.deepest = self.deepest.max(depth);
        let node = &mut self.nodes[id];
        node.depth = depth;
        node.parent = Some(parent);
        node.previous = previous;
        node.next = before;
    }

    fn place(&mut self, parent: Id, before: Option<Id>, child: NodeOrText<Id>) {
        let text = match child {
            NodeOrText::AppendNode(id) => return self.insert(parent, before, id),
            NodeOrText::AppendText(text) => text,
        };
        let previous = match before {
            Some(before) => self.nodes[before].previous,
            None => self.nodes[parent].last,
        };
        if let Some(Kind::Text(known)) = previous.map(|id| &mut self.nodes[id].kind) {
            known.push_str(&text);
            return;
        }
        let id = self.add(Kind::Text(text.to_string()));
        self.insert(parent, before, id);
    }

    pub fn children(&self, id: Id) -> impl Iterator<Item = Id> + '_ {
        std::iter::successors(self.nodes[id].first, |child| self.nodes[*child].next)
    }

    pub fn is_element(&self, id: Id) -> bool {
        matches!(self.nodes[id].kind, Kind::Element { .. })
    }

    pub fn name(&self, id: Id) -> &str {
        match &self.nodes[id].kind {
            Kind::Element { name, .. } => &name.local,
            _ => "",
        }
    }

    pub fn html_name(&self, id: Id) -> &str {
        match &self.nodes[id].kind {
            Kind::Element { name, .. } if name.ns == ns!(html) => &name.local,
            _ => "",
        }
    }

    pub fn attribute(&self, id: Id, wanted: &str) -> Option<&str> {
        let Kind::Element { attributes, .. } = &self.nodes[id].kind else {
            return None;
        };
        let found = attributes.iter().find(|item| &*item.name.local == wanted);
        found.map(|item| &*item.value)
    }

    fn push_text(&self, id: Id, out: &mut String) {
        if let Kind::Text(text) = &self.nodes[id].kind {
            out.push_str(text);
        }
        for child in self.children(id) {
            self.push_text(child, out);
        }
    }

    pub fn text(&self, id: Id) -> String {
        let mut out = String::new();
        self.push_text(id, &mut out);
        out
    }

    fn is_deeper_than(&self, root: Id, limit: usize) -> bool {
        let mut waiting = vec![(root, 0)];
        while let Some((id, depth)) = waiting.pop() {
            if depth > limit {
                return true;
            }
            waiting.extend(self.children(id).map(|child| (child, depth + 1)));
        }
        false
    }
}

#[derive(Debug)]
struct Name(Rc<QualName>);

impl ElemName for Name {
    fn ns(&self) -> &Namespace {
        &self.0.ns
    }

    fn local_name(&self) -> &LocalName {
        &self.0.local
    }
}

struct Sink(RefCell<Tree>);

impl TreeSink for Sink {
    type Handle = Id;
    type Output = Tree;
    type ElemName<'a> = Name;

    fn finish(self) -> Tree {
        self.0.into_inner()
    }

    fn parse_error(&self, _message: Cow<'static, str>) {}

    fn get_document(&self) -> Id {
        0
    }

    fn elem_name<'a>(&'a self, target: &'a Id) -> Name {
        match &self.0.borrow().nodes[*target].kind {
            Kind::Element { name, .. } => Name(name.clone()),
            _ => Name(Rc::new(QualName::new(None, ns!(), "".into()))),
        }
    }

    fn create_element(
        &self,
        name: QualName,
        attributes: Vec<Attribute>,
        flags: ElementFlags,
    ) -> Id {
        let mut tree = self.0.borrow_mut();
        let contents = flags.template.then(|| tree.add(Kind::Other));
        tree.add(Kind::Element {
            name: Rc::new(name),
            attributes,
            contents,
        })
    }

    fn create_comment(&self, _text: StrTendril) -> Id {
        self.0.borrow_mut().add(Kind::Other)
    }

    fn create_pi(&self, _target: StrTendril, _data: StrTendril) -> Id {
        self.0.borrow_mut().add(Kind::Other)
    }

    fn append(&self, parent: &Id, child: NodeOrText<Id>) {
        self.0.borrow_mut().place(*parent, None, child);
    }

    fn append_based_on_parent_node(&self, element: &Id, previous: &Id, child: NodeOrText<Id>) {
        let parent = self.0.borrow().nodes[*element].parent;
        match parent {
            Some(parent) => self.0.borrow_mut().place(parent, Some(*element), child),
            None => self.append(previous, child),
        }
    }

    fn append_doctype_to_document(&self, _: StrTendril, _: StrTendril, _: StrTendril) {}

    fn get_template_contents(&self, target: &Id) -> Id {
        match self.0.borrow().nodes[*target].kind {
            Kind::Element {
                contents: Some(contents),
                ..
            } => contents,
            _ => *target,
        }
    }

    fn same_node(&self, left: &Id, right: &Id) -> bool {
        left == right
    }

    fn set_quirks_mode(&self, _mode: QuirksMode) {}

    fn append_before_sibling(&self, sibling: &Id, child: NodeOrText<Id>) {
        let mut tree = self.0.borrow_mut();
        if let Some(parent) = tree.nodes[*sibling].parent {
            tree.place(parent, Some(*sibling), child);
        }
    }

    fn add_attrs_if_missing(&self, target: &Id, added: Vec<Attribute>) {
        if let Kind::Element { attributes, .. } = &mut self.0.borrow_mut().nodes[*target].kind {
            for item in added {
                if attributes.iter().all(|known| known.name != item.name) {
                    attributes.push(item);
                }
            }
        }
    }

    fn remove_from_parent(&self, target: &Id) {
        self.0.borrow_mut().detach(*target);
    }

    fn reparent_children(&self, node: &Id, parent: &Id) {
        let mut tree = self.0.borrow_mut();
        while let Some(child) = tree.nodes[*node].first {
            tree.insert(*parent, None, child);
        }
    }
}

pub fn parse(html: &str, limit: usize) -> Option<Tree> {
    let mut tree = Tree::default();
    tree.add(Kind::Other);
    let options = ParseOpts {
        tree_builder: TreeBuilderOpts {
            scripting_enabled: false,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut parser = parse_document(Sink(RefCell::new(tree)), options);
    let mut rest = html;
    while !rest.is_empty() {
        let end = rest.ceil_char_boundary(CHUNK_BYTES);
        parser.process(rest[..end].into());
        rest = &rest[end..];
        if parser.tokenizer.sink.sink.0.borrow().deepest > limit {
            return None;
        }
    }
    let tree = parser.finish();
    (!tree.is_deeper_than(0, limit)).then_some(tree)
}
