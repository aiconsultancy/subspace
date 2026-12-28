//! Conversation and following for project and initiative documents.

mod passage;

pub use passage::DocumentPassage;
use serde::Deserialize;
use serde_json::{Value, json};
use ureq::http::StatusCode;

use super::{
    DocumentWriteError,
    requests::{Request, WriteMethod},
};
use crate::{
    Client, Error, PageRequest,
    backend::Feature,
    model::{CommentFields, IssueSubscription, Page},
    transport::PAGE_SIZE,
    writing::{CommentIntent, comment_payload},
};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DocumentComment {
    #[serde(flatten)]
    pub fields: CommentFields,
    pub passage: Option<DocumentPassage>,
}

impl std::ops::Deref for DocumentComment {
    type Target = CommentFields;

    fn deref(&self) -> &Self::Target {
        &self.fields
    }
}

#[derive(Clone, Copy, Debug)]
pub enum DocumentCommentTarget<'a> {
    Document,
    Passage(&'a DocumentPassage),
    ReplyTo(&'a str),
}

const FEATURE: Option<Feature> = Some(Feature::DocumentComments);

// qual:allow(coupling, oi) reason: "Document comments use the issue comment input rules and the authenticated document transport."
impl Client {
    pub fn supports_document_comments(&self) -> Result<bool, Error> {
        self.supports_document_feature(Feature::DocumentComments)
    }

    /// The oldest root comments first, or the replies to one root.
    // qual:api — for the Projects Space document views.
    pub fn document_comments(
        &self,
        document: &str,
        root: Option<&str>,
        page: &PageRequest,
    ) -> Result<Page<DocumentComment>, Error> {
        let mut path = vec!["documents", document, "comments"];
        if let Some(root) = root {
            path.extend([root, "replies"]);
        }
        self.read_documents(Request {
            path,
            query: page.parameters(PAGE_SIZE)?,
            feature: FEATURE,
            ..Default::default()
        })
    }

    // qual:api — for the Projects Space document views.
    pub fn post_document_comment(
        &self,
        document: &str,
        body: &str,
        target: DocumentCommentTarget<'_>,
    ) -> Result<DocumentComment, DocumentWriteError> {
        let parent = match target {
            DocumentCommentTarget::ReplyTo(id) => Some(id),
            _ => None,
        };
        let intent = CommentIntent::new(body, parent).map_err(|_| Error::InvalidRequest)?;
        let mut body = comment_payload(&intent);
        if let DocumentCommentTarget::Passage(passage) = target {
            body["passage"] = json!(passage);
        }
        self.write_documents(
            Request {
                path: vec!["documents", document, "comments"],
                body,
                feature: FEATURE,
                ..Default::default()
            },
            StatusCode::CREATED,
            WriteMethod::Post,
        )
    }

    // qual:api — for the Projects Space document views.
    pub fn edit_document_comment(
        &self,
        document: &str,
        id: &str,
        version: i64,
        body: &str,
    ) -> Result<DocumentComment, DocumentWriteError> {
        let intent = CommentIntent::new(body, None).map_err(|_| Error::InvalidRequest)?;
        self.change_document_comment(
            vec!["documents", document, "comments", id],
            json!({"body": intent.body(), "version": version}),
            WriteMethod::Put,
        )
    }

    // qual:api — for the Projects Space document views.
    pub fn delete_document_comment(
        &self,
        document: &str,
        id: &str,
        version: i64,
    ) -> Result<DocumentComment, DocumentWriteError> {
        self.change_document_comment(
            vec!["documents", document, "comments", id, "delete"],
            json!({"version": version}),
            WriteMethod::Post,
        )
    }

    // qual:api — for the Projects Space document views.
    pub fn resolve_document_comment(
        &self,
        document: &str,
        root: &str,
        version: i64,
        resolved: bool,
    ) -> Result<DocumentComment, DocumentWriteError> {
        self.change_document_comment(
            vec!["documents", document, "comments", root, "resolution"],
            json!({"resolved": resolved, "version": version}),
            WriteMethod::Put,
        )
    }

    fn change_document_comment(
        &self,
        path: Vec<&str>,
        body: Value,
        method: WriteMethod,
    ) -> Result<DocumentComment, DocumentWriteError> {
        self.write_documents(
            Request {
                path,
                body,
                feature: FEATURE,
                ..Default::default()
            },
            StatusCode::OK,
            method,
        )
    }

    // qual:api — for the Projects Space document views.
    pub fn set_document_subscription(
        &self,
        document: &str,
        subscribed: bool,
    ) -> Result<IssueSubscription, DocumentWriteError> {
        self.write_documents(
            Request {
                path: vec!["documents", document, "subscription"],
                body: json!({"subscribed": subscribed}),
                feature: FEATURE,
                ..Default::default()
            },
            StatusCode::OK,
            WriteMethod::Put,
        )
    }
}
