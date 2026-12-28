//! How a document request is sent, and what its refusal says.

use std::{collections::BTreeMap, fmt};

use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use ureq::http::StatusCode;

use super::{CoreDocument, ServerDocumentDraft, older};
use crate::{Backend, Client, Error, backend::Feature, projects::PlanningWriteError, transport};

#[derive(Clone, Copy)]
pub(super) enum WriteMethod {
    Post,
    Put,
    Delete,
}

/// A document request in the shared route format.
#[derive(Default)]
pub(super) struct Request<'a> {
    pub path: Vec<&'a str>,
    pub query: Vec<(String, String)>,
    pub body: Value,
    /// An additional capability required for requests with no legacy route.
    pub feature: Option<Feature>,
    /// The project the document is used in, for `older` alone.
    pub project: Option<&'a str>,
}

impl Request<'_> {
    /// The `/me` feature that selects shared routes for a base request.
    fn base_feature(&self) -> &'static str {
        match self.path.first() {
            Some(&"issues") => "issueDocuments",
            _ => "documents",
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum DocumentWriteError {
    #[error(transparent)]
    Read(#[from] Error),
    #[error("The project changed. Reload the documents and try again.")]
    ProjectChanged,
    #[error("The document changed. Compare your edits with the current document.")]
    Conflict { current: Box<CoreDocument> },
    #[error("This document is archived.")]
    Archived { current: Box<CoreDocument> },
    #[error("The draft changed. Reload it before editing again.")]
    DraftChanged,
    #[error("The draft changed on another device. Compare the two drafts before continuing.")]
    OtherDraft { draft: Box<ServerDocumentDraft> },
    #[error("The document draft could not be stored on this device.")]
    DraftStorage(#[source] std::io::Error),
    #[error(transparent)]
    ChildrenChoiceRequired(DocumentRefusal),
    #[error(transparent)]
    Refused(#[from] DocumentRefusal),
    #[error("The save could not be confirmed. Reload and check the record before trying again.")]
    Unconfirmed,
}

impl DocumentWriteError {
    pub(super) fn retryable(&self) -> bool {
        matches!(self, Self::Unconfirmed)
            || matches!(self, Self::Read(error) if error.is_transient())
    }

    pub fn is_conflict(&self) -> bool {
        match self {
            Self::ProjectChanged
            | Self::Conflict { .. }
            | Self::DraftChanged
            | Self::OtherDraft { .. } => true,
            Self::Refused(refusal) => refusal.status == StatusCode::CONFLICT,
            _ => false,
        }
    }
}

/// Why the server refused a write, in its own words.
#[derive(Debug, thiserror::Error)]
pub struct DocumentRefusal {
    pub status: StatusCode,
    pub detail: Option<String>,
    pub errors: BTreeMap<String, Vec<String>>,
}

impl fmt::Display for DocumentRefusal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (&self.detail, self.status) {
            (Some(detail), _) => formatter.write_str(detail)?,
            (_, StatusCode::FORBIDDEN) => PlanningWriteError::Forbidden.fmt(formatter)?,
            (_, StatusCode::NOT_FOUND) => Error::NotFound.fmt(formatter)?,
            (_, StatusCode::CONFLICT) => PlanningWriteError::Conflict.fmt(formatter)?,
            _ => PlanningWriteError::Invalid.fmt(formatter)?,
        }
        for message in self.errors.values().flatten() {
            write!(formatter, " {message}")?;
        }
        Ok(())
    }
}

fn refusal(response: ureq::http::Response<ureq::Body>) -> DocumentWriteError {
    /// A handler explains itself in `detail`, a request validator in `message`.
    #[derive(Default, Deserialize)]
    struct Problem {
        #[serde(alias = "message")]
        detail: Option<String>,
        #[serde(default)]
        errors: BTreeMap<String, Vec<String>>,
    }

    let status = response.status();
    if transport::is_access_challenge(&response) || status == StatusCode::UNAUTHORIZED {
        return Error::SignInNeeded.into();
    }
    if status.is_success() {
        return DocumentWriteError::Unconfirmed;
    }
    if !matches!(status.as_u16(), 400 | 403 | 404 | 409 | 422) {
        return Error::UnexpectedStatus(status.as_u16()).into();
    }
    let problem: Problem = transport::read_json(response).unwrap_or_default();
    DocumentRefusal {
        status,
        detail: problem.detail.filter(|text| !text.trim().is_empty()),
        errors: problem.errors,
    }
    .into()
}

// qual:allow(coupling, oi) reason: "Document requests share the Client's account lease and authenticated transport."
impl Client {
    /// The one place that tells the two kinds of server apart.
    fn document_request<'a>(&self, request: Request<'a>) -> Result<Request<'a>, Error> {
        match request.feature {
            Some(feature) if self.supports_document_feature(feature)? => Ok(request),
            Some(_) => Err(Error::Unsupported),
            None if self.shared_document_routes(request.base_feature())? => Ok(request),
            None => older::translate(request),
        }
    }

    /// Whether this account can use the shared project and initiative document routes.
    // qual:api — the Projects Space uses this to offer the document editor.
    pub fn supports_core_documents(&self) -> Result<bool, Error> {
        self.shared_document_routes("documents")
    }

    /// Whether the server supports the page tree and its archive choices.
    pub fn supports_document_nesting(&self) -> Result<bool, Error> {
        self.supports_document_feature(Feature::DocumentNesting)
    }

    pub(super) fn supports_document_feature(&self, feature: Feature) -> Result<bool, Error> {
        self.current()?;
        let supported = match self.service() {
            Backend::Subspace => self.me()?.has_feature(feature.name()),
            Backend::Nett => self.nett_serves(feature)?,
        };
        self.current()?;
        Ok(supported)
    }

    pub(super) fn shared_document_routes(&self, feature: &str) -> Result<bool, Error> {
        self.current()?;
        let shared = self.service() == Backend::Nett || self.me()?.has_feature(feature);
        self.current()?;
        Ok(shared)
    }

    pub(super) fn read_documents<T: DeserializeOwned>(
        &self,
        request: Request<'_>,
    ) -> Result<T, Error> {
        let request = self.document_request(request)?;
        let result = self.get(&request.path, &request.query)?;
        self.current()?;
        Ok(result)
    }

    /// Sends one write. A 201 confirms a new record, a 200 a changed one.
    pub(super) fn write_documents<T: DeserializeOwned>(
        &self,
        request: Request<'_>,
        success: StatusCode,
        method: WriteMethod,
    ) -> Result<T, DocumentWriteError> {
        let request = self.document_request(request)?;
        self.send_document_write(request, success, method)
            .map_err(unconfirmed_status)
    }

    pub(super) fn write_document_empty(
        &self,
        request: Request<'_>,
        method: WriteMethod,
    ) -> Result<(), DocumentWriteError> {
        let request = self.document_request(request)?;
        let result = self
            .confirmed_write(&request, StatusCode::NO_CONTENT, method)
            .map(drop)
            .map_err(unconfirmed_status);
        self.current()?;
        result
    }

    pub(super) fn send_document_write<T: DeserializeOwned>(
        &self,
        request: Request<'_>,
        success: StatusCode,
        method: WriteMethod,
    ) -> Result<T, DocumentWriteError> {
        let result = self
            .confirmed_write(&request, success, method)
            .and_then(|response| {
                transport::read_json(response).map_err(|_| DocumentWriteError::Unconfirmed)
            });
        self.current()?;
        result
    }

    fn confirmed_write(
        &self,
        request: &Request<'_>,
        success: StatusCode,
        method: WriteMethod,
    ) -> Result<ureq::http::Response<ureq::Body>, DocumentWriteError> {
        self.current()?;
        let url = self.endpoint(&request.path, &request.query)?;
        let response = match method {
            WriteMethod::Delete => transport::delete(self, &url, transport::READ_TIMEOUT),
            WriteMethod::Put => {
                transport::put_json(self, &url, &request.body, transport::READ_TIMEOUT)
            }
            WriteMethod::Post if request.body.is_null() => {
                transport::post_json_bytes(self, &url, &[], transport::READ_TIMEOUT)
            }
            WriteMethod::Post => {
                transport::post_json(self, &url, &request.body, transport::READ_TIMEOUT)
            }
        }
        .map_err(|_| DocumentWriteError::Unconfirmed)?;
        self.current()?;
        confirm_response(response, success)
    }
}

fn confirm_response(
    response: ureq::http::Response<ureq::Body>,
    success: StatusCode,
) -> Result<ureq::http::Response<ureq::Body>, DocumentWriteError> {
    if response.status() == success {
        Ok(response)
    } else {
        Err(refusal(response))
    }
}

fn unconfirmed_status(error: DocumentWriteError) -> DocumentWriteError {
    match error {
        DocumentWriteError::Read(Error::UnexpectedStatus(_)) => DocumentWriteError::Unconfirmed,
        error => error,
    }
}
