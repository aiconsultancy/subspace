use std::sync::Arc;

use subspace_api_client::{
    Error,
    issue_evidence::{EvidenceTarget, EvidenceWriteError, IssueEvidenceUpload},
};
use uuid::Uuid;

use super::{PreparedScreenshot, Upload};
use crate::issue_evidence::writes::{IssueEvidenceScope, Outcome};

#[derive(Clone, PartialEq, Eq)]
pub(super) enum UploadFailure {
    Unsupported,
    Problem(String),
    Refused(u16),
    MissingIssue,
    MissingEntry,
    Removed,
    NoPermission,
    Failed(Error),
}

impl From<Error> for UploadFailure {
    fn from(error: Error) -> Self {
        match error {
            Error::Unsupported | Error::UnexpectedStatus(404) => Self::Unsupported,
            Error::UnexpectedStatus(code @ (400 | 413 | 415 | 422)) => Self::Refused(code),
            Error::Forbidden => Self::NoPermission,
            error => Self::Failed(error),
        }
    }
}

impl From<EvidenceWriteError> for UploadFailure {
    fn from(error: EvidenceWriteError) -> Self {
        match error {
            EvidenceWriteError::Transport(error) => error.into(),
            EvidenceWriteError::Missing(EvidenceTarget::Issue) => Self::MissingIssue,
            EvidenceWriteError::Missing(_) => Self::MissingEntry,
            EvidenceWriteError::Removed => Self::Removed,
            error => Self::Problem(error.to_string()),
        }
    }
}

pub(super) struct UploadRequest {
    file: Arc<PreparedScreenshot>,
    key: Uuid,
}

impl UploadRequest {
    pub(super) fn begin(job: &Upload) -> Self {
        Self {
            file: job.screenshot.file.clone(),
            key: job.key,
        }
    }

    pub(super) fn send(
        &self,
        scope: &IssueEvidenceScope,
        entry: &str,
    ) -> Outcome<Result<IssueEvidenceUpload, UploadFailure>> {
        scope
            .hub
            .call(|client| {
                if !scope.active() {
                    return Ok(Outcome::Inactive);
                }
                Ok(Outcome::Done(
                    client
                        .upload_issue_evidence_image(
                            &scope.issue,
                            entry,
                            &self.file.declaration,
                            &self.file.bytes,
                            self.key,
                        )
                        .map_err(UploadFailure::from),
                ))
            })
            .unwrap_or_else(|error| Outcome::Done(Err(error.into())))
    }
}
