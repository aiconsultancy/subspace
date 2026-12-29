//! Shared document drafts. The private editor shares a snapshot only on request.

use serde::Deserialize;
use serde_json::json;
use ureq::http::StatusCode;

use super::{
    DocumentWriteError, DraftText,
    requests::{Request, WriteMethod},
};
use crate::{Client, Error, backend::Feature};

const FEATURE: Option<Feature> = Some(Feature::DocumentReviews);
const REQUESTS: &str = "review-requests";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    Draft,
    InReview,
    ChangesRequested,
    Approved,
}

#[derive(Clone, Debug, Deserialize)]
#[non_exhaustive]
pub struct Passage {
    pub quote: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SharedDraft {
    pub number: u32,
    pub base_version: u32,
    pub title: String,
    pub content: String,
    pub status: Status,
    pub feedback: Option<String>,
    pub passage: Option<Passage>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Review {
    pub draft: Option<SharedDraft>,
    pub can_edit: bool,
    pub can_review: bool,
}

/// All writes name the draft on screen. Zero means no shared draft was visible.
#[derive(Clone)]
pub enum ReviewAction {
    Share { version: u32, text: DraftText },
    Restore { version: u32, revision: String },
    Request,
    Approve,
    RequestChanges { feedback: String, quote: String },
}

// qual:allow(coupling, oi) reason: "Review requests use the account-scoped document transport and feature checks."
impl Client {
    /// A read-only viewer or a service without reviews has no review panel.
    pub fn document_review(&self, document: &str) -> Result<Option<Review>, Error> {
        if !self.supports_document_feature(Feature::DocumentReviews)? {
            return Ok(None);
        }
        let request = Request {
            path: vec!["documents", document, REQUESTS],
            feature: FEATURE,
            ..Default::default()
        };
        match self.read_supported_page(request) {
            Err(Error::NotFound | Error::Forbidden) => Ok(None),
            result => result.map(Some),
        }
    }

    pub fn update_document_review(
        &self,
        document: &str,
        draft_number: u32,
        action: ReviewAction,
    ) -> Result<Review, DocumentWriteError> {
        let mut path = vec!["documents", document];
        let mut body = json!({"draftNumber":draft_number});
        match action {
            ReviewAction::Share { version, text } => {
                path.push("drafts");
                body["version"] = json!(version);
                body["title"] = json!(text.title);
                body["content"] = json!(text.content);
            }
            ReviewAction::Restore { version, revision } => {
                path.push("drafts");
                body["version"] = json!(version);
                body["restoreFromRevisionId"] = json!(revision);
            }
            ReviewAction::Request => path.push(REQUESTS),
            ReviewAction::Approve => {
                path.extend([REQUESTS, "verdicts"]);
                body["decision"] = json!("approve");
            }
            ReviewAction::RequestChanges { feedback, quote } => {
                path.extend([REQUESTS, "verdicts"]);
                body["decision"] = json!("request-changes");
                body["feedback"] = json!(feedback);
                if !quote.trim().is_empty() {
                    body["passage"] = json!({"quote":quote});
                }
            }
        }
        self.write_documents(
            Request {
                path,
                feature: FEATURE,
                body,
                ..Default::default()
            },
            StatusCode::OK,
            WriteMethod::Post,
        )
    }
}
