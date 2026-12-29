//! Comments on a decision: root comments oldest first with their reply
//! counts, a root's replies, and versioned posts, edits and deletes, each
//! attempted once. Subspace API only.

use serde_json::json;
use ureq::http::StatusCode;

use crate::model::{DecisionComment, Page};
use crate::writing::{normalized, valid_body};
use crate::{Backend, Client, Error, transport};

/// Root comments read per page.
const ROOT_PAGE: &str = "50";
/// Replies read per page.
const REPLY_PAGE: &str = "100";

/// Why a comment was not saved, in plain words. Each leaves the text where
/// it was.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum DecisionCommentError {
    #[error("Enter a comment of at most 50,000 characters.")]
    Invalid,
    #[error("This tracker doesn't take decision comments from here.")]
    Unsupported,
    #[error("Sign in under Settings › Account, then try again. Your text is still here.")]
    SignIn,
    #[error("You can't change this comment.")]
    Forbidden,
    #[error("This decision or comment is no longer available.")]
    Unavailable,
    #[error(
        "The comment changed elsewhere, or the project was archived. Your text is still here; reload the comments to see the latest."
    )]
    Conflict,
    #[error("Subspace API refused this comment. Check the text and try again.")]
    Refused,
    #[error("The service is busy. Wait before trying again.")]
    RateLimited,
    #[error("The comment was not sent. Your text is still here.")]
    NotSent,
    #[error("Couldn't confirm the change. Reload the comments before trying again.")]
    Unconfirmed,
}

// qual:allow(coupling, oi) reason: "The comment routes compose endpoint building, single-attempt transport and response classification."
impl Client {
    /// One decision comment, including replies, for a notification preview.
    pub fn decision_comment(&self, decision: &str, id: &str) -> Result<DecisionComment, Error> {
        self.comment_backend()?;
        self.get(&["decisions", decision, "comments", id], &[])
    }

    /// One page of decision `id`'s root comments, oldest first.
    pub fn decision_comments(
        &self,
        id: &str,
        cursor: Option<&str>,
    ) -> Result<Page<DecisionComment>, Error> {
        self.comment_backend()?;
        self.get(&["decisions", id, "comments"], &paged(ROOT_PAGE, cursor))
    }

    /// One page of the replies to root comment `root` on decision `id`.
    pub fn decision_comment_replies(
        &self,
        id: &str,
        root: &str,
        cursor: Option<&str>,
    ) -> Result<Page<DecisionComment>, Error> {
        self.comment_backend()?;
        self.get(
            &["decisions", id, "comments", root, "replies"],
            &paged(REPLY_PAGE, cursor),
        )
    }

    /// Posts `body` on decision `id`, as a reply to `parent` when given.
    pub fn post_decision_comment(
        &self,
        id: &str,
        body: &str,
        parent: Option<&str>,
    ) -> Result<DecisionComment, DecisionCommentError> {
        let body = checked(body)?;
        let mut payload = json!({ "body": body });
        if let Some(parent) = parent {
            payload["parentCommentId"] = json!(parent);
        }
        self.send_decision_comment(&["decisions", id, "comments"], &payload, Send::Post)
            .and_then(|response| comment(self, response))
    }

    /// Replaces comment `comment`'s body at `version`. An unchanged body
    /// keeps the version.
    pub fn edit_decision_comment(
        &self,
        id: &str,
        comment_id: &str,
        version: i64,
        body: &str,
    ) -> Result<DecisionComment, DecisionCommentError> {
        let body = checked(body)?;
        self.send_decision_comment(
            &["decisions", id, "comments", comment_id],
            &json!({ "body": body, "version": version }),
            Send::Put,
        )
        .and_then(|response| comment(self, response))
    }

    /// Deletes comment `comment` at `version`; its replies stay.
    pub fn delete_decision_comment(
        &self,
        id: &str,
        comment_id: &str,
        version: i64,
    ) -> Result<(), DecisionCommentError> {
        let response = self.send_decision_comment(
            &["decisions", id, "comments", comment_id, "delete"],
            &json!({ "version": version }),
            Send::Post,
        )?;
        refusal(&response).map_or(Ok(()), Err)
    }

    fn comment_backend(&self) -> Result<(), Error> {
        if self.backend != Backend::Subspace {
            return Err(Error::NotFound);
        }
        self.current()
    }

    fn send_decision_comment(
        &self,
        path: &[&str],
        payload: &serde_json::Value,
        send: Send,
    ) -> Result<ureq::http::Response<ureq::Body>, DecisionCommentError> {
        if self.backend != Backend::Subspace {
            return Err(DecisionCommentError::Unsupported);
        }
        self.current().map_err(|_| DecisionCommentError::SignIn)?;
        let url = self
            .endpoint(path, &[])
            .map_err(|_| DecisionCommentError::NotSent)?;
        match send {
            Send::Post => transport::post_json(self, &url, payload, transport::READ_TIMEOUT),
            Send::Put => transport::put_json(self, &url, payload, transport::READ_TIMEOUT),
        }
        .map_err(|error| {
            if crate::route::proxy_refused(&error) {
                DecisionCommentError::NotSent
            } else {
                DecisionCommentError::Unconfirmed
            }
        })
    }
}

#[derive(Clone, Copy)]
enum Send {
    Post,
    Put,
}

fn paged(limit: &str, cursor: Option<&str>) -> Vec<(String, String)> {
    let mut query = vec![("limit".to_owned(), limit.to_owned())];
    query.extend(cursor.map(|cursor| ("cursor".to_owned(), cursor.to_owned())));
    query
}

fn checked(body: &str) -> Result<String, DecisionCommentError> {
    let body = normalized(body);
    valid_body(&body)
        .then_some(body)
        .ok_or(DecisionCommentError::Invalid)
}

fn comment(
    client: &Client,
    response: ureq::http::Response<ureq::Body>,
) -> Result<DecisionComment, DecisionCommentError> {
    if let Some(refused) = refusal(&response) {
        return Err(refused);
    }
    client
        .read(response)
        .map_err(|_| DecisionCommentError::Unconfirmed)
}

/// The refusal a response carries, if it is not a success.
fn refusal(response: &ureq::http::Response<ureq::Body>) -> Option<DecisionCommentError> {
    let status = response.status();
    if transport::is_access_challenge(response) || status == StatusCode::UNAUTHORIZED {
        return Some(DecisionCommentError::SignIn);
    }
    if status.is_success() {
        return None;
    }
    Some(match status.as_u16() {
        400 | 422 => DecisionCommentError::Refused,
        403 => DecisionCommentError::Forbidden,
        404 => DecisionCommentError::Unavailable,
        409 => DecisionCommentError::Conflict,
        429 => DecisionCommentError::RateLimited,
        _ => DecisionCommentError::Unconfirmed,
    })
}
