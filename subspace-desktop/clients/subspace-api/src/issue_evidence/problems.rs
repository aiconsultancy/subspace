use serde::Deserialize;
use ureq::{
    Body,
    http::{Response, StatusCode},
};

use crate::{Error, transport};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EvidenceTarget {
    Issue,
    Entry,
    Image,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum EvidenceWriteError {
    #[error(transparent)]
    Transport(#[from] Error),
    #[error("This record is unavailable.")]
    Missing(EvidenceTarget),
    #[error("The evidence this request added has since been removed.")]
    Removed,
    #[error("This screenshot upload is in progress. Try again.")]
    UploadInProgress,
    #[error("{detail}")]
    Problem {
        status: u16,
        current_version: Option<u32>,
        detail: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Problem {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    detail: String,
    current_version: Option<u32>,
}

pub(super) fn check_evidence_response(
    response: Response<Body>,
) -> Result<Response<Body>, EvidenceWriteError> {
    let status = response.status();
    match status {
        StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_IMPLEMENTED => {
            return Err(Error::Unsupported.into());
        }
        StatusCode::NOT_FOUND if !transport::is_problem_response(&response) => {
            return Err(Error::UnexpectedStatus(status.as_u16()).into());
        }
        StatusCode::NOT_FOUND | StatusCode::CONFLICT | StatusCode::GONE
            if transport::is_problem_response(&response) => {}
        _ => return transport::check_response(response).map_err(Into::into),
    }
    let problem = transport::read_json::<Problem>(response);
    if status == StatusCode::NOT_FOUND {
        return Err(problem
            .ok()
            .and_then(|problem| match problem.kind.as_str() {
                "urn:subspace:problem:issue-not-found" => Some(EvidenceTarget::Issue),
                "urn:subspace:problem:evidence-not-found" => Some(EvidenceTarget::Entry),
                "urn:subspace:problem:evidence-image-not-found" => Some(EvidenceTarget::Image),
                _ => None,
            })
            .map_or_else(|| Error::NotFound.into(), EvidenceWriteError::Missing));
    }
    let code = status.as_u16();
    match problem {
        Ok(problem) => Err(match (code, problem.kind.as_str()) {
            (410, "urn:subspace:problem:evidence-removed") => EvidenceWriteError::Removed,
            (409, "urn:subspace:problem:upload-in-progress") => {
                EvidenceWriteError::UploadInProgress
            }
            _ if !problem.detail.is_empty() => EvidenceWriteError::Problem {
                status: code,
                detail: problem.detail,
                current_version: problem.current_version,
            },
            _ => Error::UnexpectedStatus(code).into(),
        }),
        Err(_) => Err(Error::UnexpectedStatus(code).into()),
    }
}
