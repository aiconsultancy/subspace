use std::sync::Arc;

use subspace_api_client::{
    Error,
    issue_evidence::{
        IssueEvidence, IssueEvidenceImage, IssueEvidenceRead, MAX_ISSUE_EVIDENCE_IMAGES,
    },
};

use super::{PreparedScreenshot, Upload, UploadState};
use crate::issue_evidence::writes::{IssueEvidenceScope, Outcome};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum UploadFailure {
    Unsupported,
    AtCapacity,
    Refused(u16),
    MissingIssue,
    MissingEntry,
    NoPermission,
    Failed(Error),
}

impl From<Error> for UploadFailure {
    fn from(error: Error) -> Self {
        match error {
            Error::Unsupported => Self::Unsupported,
            Error::UnexpectedStatus(409) => Self::AtCapacity,
            Error::UnexpectedStatus(code @ (400 | 413 | 415 | 422)) => Self::Refused(code),
            Error::NotFound => Self::MissingEntry,
            error => Self::Failed(error),
        }
    }
}

pub(super) struct UploadRequest {
    file: Arc<PreparedScreenshot>,
    previous_attempt: Option<Vec<String>>,
}

impl UploadRequest {
    pub(super) fn send(
        &self,
        scope: &IssueEvidenceScope,
        entry_id: &str,
    ) -> Outcome<Result<IssueEvidenceImage, UploadFailure>> {
        scope
            .hub
            .call(|client| {
                if let Some(seen) = &self.previous_attempt {
                    let entries = match client.issue_evidence(&scope.issue, || scope.active())? {
                        IssueEvidenceRead::Retired => return Ok(Outcome::Inactive),
                        IssueEvidenceRead::Unsupported => {
                            return Ok(Outcome::Done(Err(UploadFailure::Unsupported)));
                        }
                        IssueEvidenceRead::Missing => {
                            return Ok(Outcome::Done(Err(UploadFailure::MissingIssue)));
                        }
                        IssueEvidenceRead::UnmarkedNotFound => {
                            return Ok(Outcome::Done(Err(UploadFailure::MissingEntry)));
                        }
                        IssueEvidenceRead::Entries(entries) => entries,
                    };
                    match self.find_previous(entries, entry_id, seen) {
                        Ok(Some(image)) => return Ok(Outcome::Done(Ok(image))),
                        Err(error) => return Ok(Outcome::Done(Err(error))),
                        Ok(None) => {}
                    }
                }
                if !scope.active() {
                    return Ok(Outcome::Inactive);
                }
                Ok(Outcome::Done(
                    client
                        .upload_issue_evidence_image(
                            &scope.issue,
                            entry_id,
                            &self.file.declaration,
                            &self.file.bytes,
                        )
                        .map_err(UploadFailure::from),
                ))
            })
            .unwrap_or_else(|error| Outcome::Done(Err(error.into())))
    }

    pub(super) fn begin(row: &mut Upload, images: Vec<String>) -> Self {
        let request = Self {
            file: row.screenshot.file.clone(),
            previous_attempt: row.seen.clone(),
        };
        row.seen.get_or_insert(images);
        row.state = UploadState::Sending;
        request
    }

    fn find_previous(
        &self,
        entries: Vec<IssueEvidence>,
        entry_id: &str,
        seen: &[String],
    ) -> Result<Option<IssueEvidenceImage>, UploadFailure> {
        let entry = entries
            .into_iter()
            .find(|row| row.id == entry_id)
            .ok_or(UploadFailure::MissingEntry)?;
        if !entry.can_edit {
            return Err(UploadFailure::NoPermission);
        }
        let count = entry.media.len();
        let image = entry
            .media
            .into_iter()
            .find(|image| !seen.contains(&image.id) && image.matches(&self.file.declaration));
        if image.is_none() && count >= MAX_ISSUE_EVIDENCE_IMAGES {
            return Err(UploadFailure::AtCapacity);
        }
        Ok(image)
    }
}
