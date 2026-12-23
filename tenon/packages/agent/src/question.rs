use std::fmt;
use std::future::Future;
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::ids;
use crate::permission::Caller;

type Answers = Vec<Vec<String>>;
type Notify = Box<dyn Fn(&str, Value) + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Dismissed;

impl fmt::Display for Dismissed {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        out.write_str("The user dismissed this question")
    }
}

struct Pending {
    id: String,
    thread_id: String,
    request: Value,
    answer: oneshot::Sender<Answers>,
}

pub struct Questions {
    pending: Mutex<Vec<Pending>>,
    notify: Notify,
}

struct Waiting<'a> {
    owner: &'a Questions,
    id: String,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.owner.pending().retain(|item| item.id != self.id);
    }
}

impl Questions {
    pub fn new(notify: impl Fn(&str, Value) + Send + Sync + 'static) -> Self {
        Self {
            pending: Mutex::default(),
            notify: Box::new(notify),
        }
    }

    fn pending(&self) -> MutexGuard<'_, Vec<Pending>> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn ask(
        &self,
        questions: Value,
        caller: Caller<'_>,
    ) -> impl Future<Output = Result<Answers, Dismissed>> + Send + '_ {
        let id = ids::ascending("que");
        let request = json!({
            "id": id,
            "sessionID": caller.thread_id,
            "questions": questions,
            "tool": { "messageID": caller.message_id, "callID": caller.call_id },
        });
        let (answer, receiver) = oneshot::channel();
        self.pending().push(Pending {
            id: id.clone(),
            thread_id: caller.thread_id.to_owned(),
            request: request.clone(),
            answer,
        });
        let waiting = Waiting { owner: self, id };
        (self.notify)("question.asked", request);
        async move {
            let answer = receiver.await.map_err(|_| Dismissed);
            drop(waiting);
            answer
        }
    }

    fn take(&self, id: &str) -> Option<Pending> {
        let mut pending = self.pending();
        let index = pending.iter().position(|item| item.id == id)?;
        Some(pending.remove(index))
    }

    pub fn reply(&self, id: &str, answers: Answers) -> bool {
        let Some(item) = self.take(id) else {
            return false;
        };
        let data = json!({ "sessionID": item.thread_id, "requestID": id, "answers": answers });
        (self.notify)("question.replied", data);
        let _ = item.answer.send(answers);
        true
    }

    pub fn reject(&self, id: &str) -> bool {
        let Some(item) = self.take(id) else {
            return false;
        };
        let data = json!({ "sessionID": item.thread_id, "requestID": id });
        (self.notify)("question.rejected", data);
        true
    }

    pub fn list(&self) -> Vec<Value> {
        self.pending()
            .iter()
            .map(|item| item.request.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::pin::pin;
    use std::sync::Arc;
    use std::task::{Context, Poll, Waker};

    #[test]
    fn answers_dismisses_and_forgets_questions() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let seen = events.clone();
        let questions = Questions::new(move |kind, _| seen.lock().unwrap().push(kind.to_owned()));
        let caller = Caller {
            thread_id: "ses_one",
            message_id: "msg_one",
            call_id: "call",
        };
        let ask = || questions.ask(json!([]), caller);
        let mut context = Context::from_waker(Waker::noop());
        let id = |index: usize| {
            let id = questions.list()[index]["id"].clone();
            id.as_str().unwrap().to_owned()
        };

        let mut first = pin!(ask());
        let mut second = pin!(ask());
        assert!(first.as_mut().poll(&mut context).is_pending());
        assert!(questions.reply(&id(0), vec![vec!["Yes".into()]]));
        let answer = first.as_mut().poll(&mut context);
        assert_eq!(answer, Poll::Ready(Ok(vec![vec!["Yes".into()]])));
        assert!(questions.reject(&id(0)));
        let answer = second.as_mut().poll(&mut context);
        assert_eq!(answer, Poll::Ready(Err(Dismissed)));
        assert!(!questions.reply("que_unknown", Vec::new()));
        assert!(!questions.reject("que_unknown"));

        drop(ask());
        assert!(questions.list().is_empty());
        let events = events.lock().unwrap().join(" ");
        assert_eq!(
            events,
            "question.asked question.asked question.replied question.rejected question.asked"
        );
    }
}
