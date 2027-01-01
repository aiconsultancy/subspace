//! Conversation and following for project and initiative documents.

mod passage;

pub use passage::{DocumentPassage, PassageError};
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
    collect_pages,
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

/// A root comment and its replies, oldest first.
#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct DocumentThread {
    pub root: DocumentComment,
    pub replies: Vec<DocumentComment>,
}

impl DocumentThread {
    pub fn new(root: DocumentComment, replies: Vec<DocumentComment>) -> Self {
        Self { root, replies }
    }

    pub fn comments(&self) -> impl Iterator<Item = &DocumentComment> {
        std::iter::once(&self.root).chain(&self.replies)
    }
}

fn comments_request<'a>(
    document: &'a str,
    root: Option<&'a str>,
    page: &PageRequest,
) -> Result<Request<'a>, Error> {
    let mut path = vec!["documents", document, "comments"];
    if let Some(root) = root {
        path.extend([root, "replies"]);
    }
    Ok(Request {
        path,
        query: page.parameters(PAGE_SIZE)?,
        features: FEATURES,
        ..Default::default()
    })
}

const FEATURES: &[Feature] = &[Feature::DocumentComments];

// qual:allow(coupling, oi) reason: "Document comments use the issue comment input rules and the authenticated document transport."
impl Client {
    pub fn supports_document_comments(&self) -> Result<bool, Error> {
        self.supports_document_feature(Feature::DocumentComments)
    }

    /// The oldest root comments first, or the replies to one root.
    pub fn document_comments(
        &self,
        document: &str,
        root: Option<&str>,
        page: &PageRequest,
    ) -> Result<Page<DocumentComment>, Error> {
        self.read_documents(comments_request(document, root, page)?)
    }

    /// One comment on the document, a root or a reply.
    pub fn document_comment(&self, document: &str, id: &str) -> Result<DocumentComment, Error> {
        self.read_documents(Request {
            path: vec!["documents", document, "comments", id],
            features: FEATURES,
            ..Default::default()
        })
    }

    /// Every thread on the document, oldest first.
    pub fn document_threads(&self, document: &str) -> Result<Vec<DocumentThread>, Error> {
        let read = |root: Option<&str>| {
            collect_pages(|page| {
                // The first page of roots checks support for the whole read.
                if root.is_none() && page.cursor.is_none() {
                    return self.document_comments(document, root, page);
                }
                self.read_supported_page(comments_request(document, root, page)?)
            })
        };
        read(None)?
            .into_iter()
            .map(|root| {
                let replies = if root.has_replies {
                    read(Some(&root.id))?
                } else {
                    Vec::new()
                };
                Ok(DocumentThread::new(root, replies))
            })
            .collect()
    }

    /// Posts a comment on the document, on a `passage` of it, or a reply.
    pub fn post_document_comment(
        &self,
        document: &str,
        intent: &CommentIntent,
        passage: Option<&DocumentPassage>,
    ) -> Result<DocumentComment, DocumentWriteError> {
        let mut body = comment_payload(intent);
        if let Some(passage) = passage {
            body["passage"] = json!(passage);
        }
        self.write_documents(
            Request {
                path: vec!["documents", document, "comments"],
                body,
                features: FEATURES,
                ..Default::default()
            },
            StatusCode::CREATED,
            WriteMethod::Post,
        )
    }

    pub fn edit_document_comment(
        &self,
        document: &str,
        id: &str,
        version: i64,
        intent: &CommentIntent,
    ) -> Result<DocumentComment, DocumentWriteError> {
        self.change_document_comment(
            vec!["documents", document, "comments", id],
            json!({"body": intent.body(), "version": version}),
            WriteMethod::Put,
        )
    }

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
                features: FEATURES,
                ..Default::default()
            },
            StatusCode::OK,
            method,
        )
    }

    pub fn set_document_subscription(
        &self,
        document: &str,
        subscribed: bool,
    ) -> Result<IssueSubscription, DocumentWriteError> {
        self.write_documents(
            Request {
                path: vec!["documents", document, "subscription"],
                body: json!({"subscribed": subscribed}),
                features: FEATURES,
                ..Default::default()
            },
            StatusCode::OK,
            WriteMethod::Put,
        )
    }
}
