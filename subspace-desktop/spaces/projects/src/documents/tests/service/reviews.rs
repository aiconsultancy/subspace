//! A project that requires review before publication.

use serde_json::{Value, json};

use super::{Reply, Stored};

impl Stored {
    pub(super) fn answer_review(&mut self, method: &str, action: &str, body: &Value) -> Reply {
        if !self.features.contains(&"documentReviews") {
            return (404, Value::Null);
        }
        if method == "GET" {
            return self.review();
        }
        if let Some(refusal) = self.refusal.take() {
            return refusal;
        }
        let draft = &self.shared_draft;
        let number = draft["number"].as_u64().unwrap_or_default();
        if body["draftNumber"] != number {
            return (409, json!({"detail": "The shared draft changed."}));
        }
        match (action, body["decision"].as_str()) {
            ("/drafts", _) if body["version"] == self.version => {
                self.shared_draft = json!({
                    "number": number + 1, "baseVersion": self.version, "status": "draft",
                    "title": body["title"], "content": body["content"], "author": "ada"
                });
            }
            ("/review-requests", _) => self.shared_draft["status"] = json!("in-review"),
            ("/review-requests/verdicts", Some("request-changes")) => {
                self.shared_draft["status"] = json!("changes-requested");
                self.shared_draft["feedback"] = body["feedback"].clone();
                self.shared_draft["passage"] = body["passage"].clone();
            }
            ("/review-requests/verdicts", Some("approve")) => {
                let draft = self.shared_draft.clone();
                let text = |key: &str| draft[key].as_str().unwrap();
                self.publish(text("title"), text("content"), "Ada Kim");
                self.shared_draft["status"] = json!("approved");
            }
            _ => return (409, json!({"detail": "Cannot update this review."})),
        }
        self.review()
    }

    fn review(&self) -> Reply {
        let draft = &self.shared_draft;
        let reviewer = draft["status"] == "in-review" && draft["author"] != "ada";
        (
            200,
            json!({"draft":draft, "canEdit":true, "canReview":reviewer}),
        )
    }
}
