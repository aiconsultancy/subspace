//! The private draft that a Subspace service keeps for the person.

use serde_json::{Value, json};

use super::{Reply, Stored};

pub(crate) struct ServiceDraft {
    pub(crate) title: String,
    pub(crate) content: String,
    pub(crate) base: usize,
    pub(crate) token: u32,
}

impl Stored {
    /// Another device saves the draft.
    pub(crate) fn draft_elsewhere(&mut self, content: &str) {
        let base = self.draft.as_ref().map(|draft| draft.base);
        self.tokens += 1;
        self.draft = Some(ServiceDraft {
            title: "Runbook".into(),
            content: content.into(),
            base: base.unwrap_or(self.revisions.len()),
            token: self.tokens,
        });
    }

    /// `action` is what follows the draft's address.
    pub(super) fn answer_draft(&mut self, method: &str, action: &str, body: &Value) -> Reply {
        if !self.drafts {
            // A route it does not have gets no answer of its own.
            return (404, Value::Null);
        }
        if self.archived || self.gone {
            return (404, json!({"detail": "Document unavailable for editing."}));
        }
        if method == "GET" {
            return (200, self.draft_state());
        }
        if let Some(refusal) = self.refusal.take() {
            return refusal;
        }
        let token = self
            .draft
            .as_ref()
            .map(|draft| json!(draft.token.to_string()));
        if body.get("token") != token.as_ref() {
            return (
                409,
                json!({"detail": "The draft changed. Reload it before editing again."}),
            );
        }
        match action {
            "" => {
                self.tokens += 1;
                let text = |key: &str| body[key].as_str().unwrap().to_owned();
                self.draft = Some(ServiceDraft {
                    title: text("title"),
                    content: text("content"),
                    base: body["baseRevision"].as_u64().unwrap() as usize,
                    token: self.tokens,
                });
            }
            "/publish" => {
                let draft = self.draft.take().unwrap();
                self.publish(&draft.title, &draft.content, "Ada Kim");
            }
            _ => self.draft = None,
        }
        (200, self.draft_state())
    }

    fn draft_state(&self) -> Value {
        let draft = self.draft.as_ref().map(|draft| {
            json!({
                "title": draft.title, "content": draft.content, "baseRevision": draft.base,
                "token": draft.token.to_string()
            })
        });
        json!({"latestRevision": self.revisions.len(), "draft": draft})
    }
}
