use std::collections::HashSet;
use std::fmt;
use std::future::Future;
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde_json::{json, Map, Value};
use tenon_engine::json::stringify;
use tenon_engine::wildcard;
use tokio::sync::oneshot;

use crate::ids;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Allow,
    Ask,
    Deny,
}

impl Action {
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "allow" => Some(Self::Allow),
            "ask" => Some(Self::Ask),
            "deny" => Some(Self::Deny),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Ask => "ask",
            Self::Deny => "deny",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rule {
    pub permission: String,
    pub pattern: String,
    pub action: Action,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refusal {
    Rejected,
    Corrected(String),
    Denied(Vec<Rule>),
}

impl fmt::Display for Refusal {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Rejected => {
                write!(out, "The user rejected permission to use this specific tool call.")
            }
            Self::Corrected(feedback) => write!(
                out,
                "The user rejected permission to use this specific tool call with the following feedback: {feedback}"
            ),
            Self::Denied(rules) => {
                let rules = rules.iter().map(|rule| {
                    json!({
                        "permission": rule.permission,
                        "pattern": rule.pattern,
                        "action": rule.action.as_str(),
                    })
                });
                write!(
                    out,
                    "The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules {}",
                    stringify(&rules.collect())
                )
            }
        }
    }
}

fn matches(text: &str, pattern: &str) -> bool {
    wildcard::matches(text, pattern, cfg!(windows))
}

pub fn evaluate<'a>(
    permission: &str,
    pattern: &str,
    rules: impl DoubleEndedIterator<Item = &'a Rule>,
) -> Action {
    rules
        .rev()
        .find(|rule| matches(permission, &rule.permission) && matches(pattern, &rule.pattern))
        .map_or(Action::Ask, |rule| rule.action)
}

fn expand(pattern: &str, home: &str) -> String {
    let rest = match pattern {
        "~" => Some(""),
        _ if pattern.starts_with("~/") => Some(&pattern[1..]),
        _ => pattern.strip_prefix("$HOME"),
    };
    rest.map_or_else(|| pattern.to_owned(), |rest| format!("{home}{rest}"))
}

pub fn from_config(config: &Map<String, Value>, home: &str) -> Vec<Rule> {
    let rule = |permission: &str, pattern: String, action: &Value| {
        Some(Rule {
            permission: permission.to_owned(),
            pattern,
            action: Action::parse(action.as_str()?)?,
        })
    };
    config
        .iter()
        .flat_map(|(permission, value)| match value {
            Value::Object(patterns) => patterns
                .iter()
                .filter_map(|(pattern, action)| rule(permission, expand(pattern, home), action))
                .collect::<Vec<_>>(),
            action => rule(permission, "*".into(), action).into_iter().collect(),
        })
        .collect()
}

pub fn is_disabled(tool: &str, rules: &[Rule]) -> bool {
    let permission = match tool {
        "edit" | "write" | "apply_patch" => "edit",
        "list_mcp_resources" | "list_mcp_resource_templates" | "read_mcp_resource" => "read",
        other => other,
    };
    rules
        .iter()
        .rfind(|rule| matches(permission, &rule.permission))
        .is_some_and(|rule| rule.pattern == "*" && rule.action == Action::Deny)
}

const ARITY: [(&str, usize); 136] = [
    ("aws", 3),
    ("az", 3),
    ("bazel", 2),
    ("brew", 2),
    ("bun", 2),
    ("bun run", 3),
    ("bun x", 3),
    ("cargo", 2),
    ("cargo add", 3),
    ("cargo run", 3),
    ("cat", 1),
    ("cd", 1),
    ("cdk", 2),
    ("cf", 2),
    ("chmod", 1),
    ("chown", 1),
    ("cmake", 2),
    ("composer", 2),
    ("consul", 2),
    ("consul kv", 3),
    ("cp", 1),
    ("crictl", 2),
    ("deno", 2),
    ("deno task", 3),
    ("docker", 2),
    ("docker builder", 3),
    ("docker compose", 3),
    ("docker container", 3),
    ("docker image", 3),
    ("docker network", 3),
    ("docker volume", 3),
    ("doctl", 3),
    ("echo", 1),
    ("eksctl", 2),
    ("eksctl create", 3),
    ("env", 1),
    ("export", 1),
    ("firebase", 2),
    ("flyctl", 2),
    ("gcloud", 3),
    ("gh", 3),
    ("git", 2),
    ("git config", 3),
    ("git remote", 3),
    ("git stash", 3),
    ("go", 2),
    ("gradle", 2),
    ("grep", 1),
    ("helm", 2),
    ("heroku", 2),
    ("hugo", 2),
    ("ip", 2),
    ("ip addr", 3),
    ("ip link", 3),
    ("ip netns", 3),
    ("ip route", 3),
    ("kill", 1),
    ("killall", 1),
    ("kind", 2),
    ("kind create", 3),
    ("kubectl", 2),
    ("kubectl kustomize", 3),
    ("kubectl rollout", 3),
    ("kustomize", 2),
    ("ln", 1),
    ("ls", 1),
    ("make", 2),
    ("mc", 2),
    ("mc admin", 3),
    ("minikube", 2),
    ("mkdir", 1),
    ("mongosh", 2),
    ("mv", 1),
    ("mvn", 2),
    ("mysql", 2),
    ("ng", 2),
    ("npm", 2),
    ("npm exec", 3),
    ("npm init", 3),
    ("npm run", 3),
    ("npm view", 3),
    ("nvm", 2),
    ("nx", 2),
    ("openssl", 2),
    ("openssl req", 3),
    ("openssl x509", 3),
    ("pip", 2),
    ("pipenv", 2),
    ("pnpm", 2),
    ("pnpm dlx", 3),
    ("pnpm exec", 3),
    ("pnpm run", 3),
    ("podman", 2),
    ("podman container", 3),
    ("podman image", 3),
    ("poetry", 2),
    ("ps", 1),
    ("psql", 2),
    ("pulumi", 2),
    ("pulumi stack", 3),
    ("pwd", 1),
    ("pyenv", 2),
    ("python", 2),
    ("rake", 2),
    ("rbenv", 2),
    ("redis-cli", 2),
    ("rm", 1),
    ("rmdir", 1),
    ("rustup", 2),
    ("serverless", 2),
    ("sfdx", 3),
    ("skaffold", 2),
    ("sleep", 1),
    ("sls", 2),
    ("source", 1),
    ("sst", 2),
    ("swift", 2),
    ("systemctl", 2),
    ("tail", 1),
    ("terraform", 2),
    ("terraform workspace", 3),
    ("tmux", 2),
    ("touch", 1),
    ("turbo", 2),
    ("ufw", 2),
    ("unset", 1),
    ("vault", 2),
    ("vault auth", 3),
    ("vault kv", 3),
    ("vercel", 2),
    ("volta", 2),
    ("which", 1),
    ("wp", 2),
    ("yarn", 2),
    ("yarn dlx", 3),
    ("yarn run", 3),
];

pub fn command_prefix<'a>(tokens: &'a [&'a str]) -> &'a [&'a str] {
    let known = (1..=tokens.len().min(2)).rev().find_map(|length| {
        let name = tokens[..length].join(" ");
        let found = ARITY.binary_search_by(|(known, _)| (*known).cmp(name.as_str()));
        found.ok().map(|index| ARITY[index].1)
    });
    &tokens[..known.unwrap_or(1).min(tokens.len())]
}

#[derive(Clone, Debug)]
pub struct Ask {
    pub permission: String,
    pub patterns: Vec<String>,
    pub always: Vec<String>,
    pub metadata: Value,
}

#[derive(Clone, Copy, Debug)]
pub struct Caller<'a> {
    pub thread_id: &'a str,
    pub message_id: &'a str,
    pub call_id: &'a str,
}

#[derive(Clone, Debug)]
pub enum Reply {
    Once,
    Always,
    Reject(Option<String>),
}

struct Pending {
    id: String,
    thread_id: String,
    ask: Ask,
    request: Value,
    answer: oneshot::Sender<Result<(), Refusal>>,
}

#[derive(Default)]
struct State {
    approved: Vec<Rule>,
    pending: Vec<Pending>,
}

type Notify = Box<dyn Fn(&str, Value) + Send + Sync>;

pub struct Permissions {
    state: Mutex<State>,
    notify: Notify,
}

struct Waiting<'a> {
    owner: &'a Permissions,
    id: String,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.owner.state().pending.retain(|item| item.id != self.id);
    }
}

impl Permissions {
    pub fn new(notify: impl Fn(&str, Value) + Send + Sync + 'static) -> Self {
        Self {
            state: Mutex::default(),
            notify: Box::new(notify),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn ask<'a>(
        &'a self,
        ask: Ask,
        caller: Caller<'_>,
        rules: &[Rule],
    ) -> impl Future<Output = Result<(), Refusal>> + Send + 'a {
        let started = self.start(ask, caller, rules);
        async move {
            let Some((waiting, answer)) = started? else {
                return Ok(());
            };
            let answer = answer.await.unwrap_or(Err(Refusal::Rejected));
            drop(waiting);
            answer
        }
    }

    #[allow(clippy::type_complexity)]
    fn start(
        &self,
        ask: Ask,
        caller: Caller<'_>,
        rules: &[Rule],
    ) -> Result<Option<(Waiting<'_>, oneshot::Receiver<Result<(), Refusal>>)>, Refusal> {
        let mut state = self.state();
        let mut asking = false;
        for pattern in &ask.patterns {
            match evaluate(
                &ask.permission,
                pattern,
                rules.iter().chain(&state.approved),
            ) {
                Action::Deny => {
                    let relevant = rules
                        .iter()
                        .filter(|rule| matches(&ask.permission, &rule.permission));
                    return Err(Refusal::Denied(relevant.cloned().collect()));
                }
                Action::Ask => asking = true,
                Action::Allow => {}
            }
        }
        if !asking {
            return Ok(None);
        }
        let id = ids::ascending("per");
        let request = json!({
            "id": id,
            "sessionID": caller.thread_id,
            "permission": ask.permission,
            "patterns": ask.patterns,
            "metadata": ask.metadata,
            "always": ask.always,
            "tool": { "messageID": caller.message_id, "callID": caller.call_id },
        });
        let (answer, receiver) = oneshot::channel();
        state.pending.push(Pending {
            id: id.clone(),
            thread_id: caller.thread_id.to_owned(),
            ask,
            request: request.clone(),
            answer,
        });
        drop(state);
        (self.notify)("permission.asked", request);
        Ok(Some((Waiting { owner: self, id }, receiver)))
    }

    fn answer(&self, item: Pending, reply: &str, answer: Result<(), Refusal>) {
        let data = json!({ "sessionID": item.thread_id, "requestID": item.id, "reply": reply });
        (self.notify)("permission.replied", data);
        let _ = item.answer.send(answer);
    }

    pub fn reply(&self, id: &str, reply: Reply) -> bool {
        let mut state = self.state();
        let Some(index) = state.pending.iter().position(|item| item.id == id) else {
            return false;
        };
        let first = state.pending.remove(index);
        let (name, answer) = match reply {
            Reply::Once => {
                drop(state);
                self.answer(first, "once", Ok(()));
                return true;
            }
            Reply::Always => {
                let permission = &first.ask.permission;
                state
                    .approved
                    .extend(first.ask.always.iter().map(|pattern| Rule {
                        permission: permission.clone(),
                        pattern: pattern.clone(),
                        action: Action::Allow,
                    }));
                ("always", Ok(()))
            }
            Reply::Reject(feedback) => {
                let feedback = feedback.filter(|text| !text.is_empty());
                (
                    "reject",
                    Err(feedback.map_or(Refusal::Rejected, Refusal::Corrected)),
                )
            }
        };
        let State { approved, pending } = &mut *state;
        let settled = |item: &mut Pending| {
            let allowed = |pattern: &String| {
                evaluate(&item.ask.permission, pattern, approved.iter()) == Action::Allow
            };
            item.thread_id == first.thread_id
                && (answer.is_err() || item.ask.patterns.iter().all(allowed))
        };
        let others: Vec<_> = pending.extract_if(.., settled).collect();
        drop(state);
        for item in std::iter::once(first).chain(others) {
            self.answer(item, name, answer.clone());
        }
        true
    }

    pub fn list(&self) -> Vec<Value> {
        let state = self.state();
        state
            .pending
            .iter()
            .map(|item| item.request.clone())
            .collect()
    }
}

pub fn hidden<'a>(tools: impl Iterator<Item = &'a str>, rules: &[Rule]) -> HashSet<&'a str> {
    tools.filter(|tool| is_disabled(tool, rules)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::pin::pin;
    use std::task::{Context, Waker};

    #[test]
    fn forgets_a_request_when_its_tool_call_stops() {
        let permissions = Permissions::new(|_, _| {});
        let ask = Ask {
            permission: "bash".into(),
            patterns: vec!["ls".into()],
            always: Vec::new(),
            metadata: json!({}),
        };
        let caller = Caller {
            thread_id: "ses_one",
            message_id: "msg_one",
            call_id: "call",
        };
        {
            let mut waiting = pin!(permissions.ask(ask, caller, &[]));
            let mut context = Context::from_waker(Waker::noop());
            assert!(waiting.as_mut().poll(&mut context).is_pending());
            assert_eq!(permissions.list().len(), 1);
        }
        assert!(permissions.list().is_empty());
    }

    #[test]
    fn treats_empty_feedback_as_a_plain_rejection() {
        let permissions = Permissions::new(|_, _| {});
        let ask = Ask {
            permission: "bash".into(),
            patterns: vec!["ls".into()],
            always: Vec::new(),
            metadata: json!({}),
        };
        let caller = Caller {
            thread_id: "ses_one",
            message_id: "msg_one",
            call_id: "call",
        };
        let mut waiting = pin!(permissions.ask(ask, caller, &[]));
        let id = permissions.list()[0]["id"].as_str().unwrap().to_owned();
        assert!(permissions.reply(&id, Reply::Reject(Some(String::new()))));
        let answer = waiting
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()));
        assert_eq!(answer, std::task::Poll::Ready(Err(Refusal::Rejected)));
    }

    #[test]
    fn knows_how_much_of_a_command_names_it() {
        let prefix = |tokens: &[&str]| command_prefix(tokens).join(" ");
        assert!(ARITY.is_sorted_by_key(|(name, _)| *name));
        assert_eq!(prefix(&["npm", "run", "dev", "x"]), "npm run dev");
        assert_eq!(prefix(&["git", "checkout", "main"]), "git checkout");
        assert_eq!(
            prefix(&["docker", "compose", "up", "x"]),
            "docker compose up"
        );
        assert_eq!(prefix(&["unknown", "command"]), "unknown");
        assert_eq!(prefix(&["aws"]), "aws");
        assert_eq!(prefix(&[]), "");
    }

    #[test]
    fn hides_tools_that_are_denied_outright() {
        let config = json!({ "edit": "deny", "bash": { "*": "deny", "ls": "allow" }, "read": { "a": "deny" } });
        let rules = from_config(config.as_object().unwrap(), "/home/tester");
        let tools = ["write", "apply_patch", "bash", "read_mcp_resource", "glob"];
        let mut hidden: Vec<_> = hidden(tools.into_iter(), &rules).into_iter().collect();
        hidden.sort_unstable();
        assert_eq!(hidden, ["apply_patch", "write"]);
    }
}
