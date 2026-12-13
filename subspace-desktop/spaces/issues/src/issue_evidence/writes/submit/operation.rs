use std::sync::Arc;

use gpui_kit::Context;
use subspace_api_client::issue_evidence::{
    EvidenceWriteError, IssueEvidence, IssueEvidenceChanges, IssueEvidenceFields,
    MAX_ISSUE_EVIDENCE_IMAGES,
};

use super::super::AddAttempt;
use super::{IssueEvidenceScope, Outcome};
use crate::{
    Issues,
    issue_evidence::{
        Entry,
        dialog::{IssueEvidenceDialog, IssueEvidenceDraft, IssueEvidenceForm, Submission},
    },
};

pub(super) enum IssueEvidenceWrite {
    Add(Arc<AddAttempt>, bool),
    Edit(String, u32, IssueEvidenceChanges),
    RemoveEntry(String, u32),
    RemoveImage(String, String),
}

pub(super) enum Save {
    Unchanged(String),
    Send(IssueEvidenceWrite),
}

impl IssueEvidenceWrite {
    pub(super) fn send(
        &self,
        scope: &IssueEvidenceScope,
    ) -> Outcome<Result<IssueEvidence, EvidenceWriteError>> {
        if !scope.active() {
            return Outcome::Inactive;
        }
        let issue = &scope.issue;
        let result = scope.hub.call(|client| {
            Ok(match self {
                Self::Add(attempt, _) => attempt.send(client, issue),
                Self::Edit(id, version, fields) => {
                    client.edit_issue_evidence(issue, id, *version, fields)
                }
                Self::RemoveEntry(id, version) => client.remove_issue_evidence(issue, id, *version),
                Self::RemoveImage(id, image) => {
                    client.remove_issue_evidence_image(issue, id, image)
                }
            })
        });
        Outcome::Done(result.unwrap_or_else(|error| Err(error.into())))
    }

    pub(super) fn removal(&self) -> Option<(&str, Option<&str>)> {
        match self {
            Self::RemoveEntry(id, _) => Some((id, None)),
            Self::RemoveImage(id, image) => Some((id, Some(image))),
            _ => None,
        }
    }
}

// qual:allow(coupling, oi) reason: "Evidence write admission uses the form, current permissions and in-flight screenshots."
impl Issues {
    pub(super) fn issue_evidence_write(
        &self,
        scope: &IssueEvidenceScope,
        dialog: &IssueEvidenceDialog,
        cx: &Context<Self>,
    ) -> Result<Save, &'static str> {
        let issue = &scope.issue;
        match &dialog.form {
            IssueEvidenceForm::Add(draft) => self.add_evidence_attempt(dialog, draft, cx),
            IssueEvidenceForm::Edit {
                draft,
                entry,
                basis,
                version,
            } => {
                let row = self.writable_evidence_entry(issue, entry)?;
                let uploads = &self.issue_evidence.writes.uploads;
                let count =
                    row.data.media.len() + uploads.count(issue, entry) + draft.screenshots.len();
                check_capacity(count)?;
                let changes = draft.changes(basis, cx)?;
                check_content(changes.note_after(row.data.note.as_deref()), count)?;
                Ok(save_edit(entry, *version, changes))
            }
            IssueEvidenceForm::RemoveImage { entry, image, .. } => {
                self.writable_evidence_entry(issue, entry)?;
                Ok(Save::Send(IssueEvidenceWrite::RemoveImage(
                    entry.clone(),
                    image.clone(),
                )))
            }
            IssueEvidenceForm::RemoveEntry { entry, version, .. } => {
                self.writable_evidence_entry(issue, entry)?;
                Ok(Save::Send(IssueEvidenceWrite::RemoveEntry(
                    entry.clone(),
                    *version,
                )))
            }
        }
    }

    fn add_evidence_attempt(
        &self,
        dialog: &IssueEvidenceDialog,
        draft: &IssueEvidenceDraft,
        cx: &Context<Self>,
    ) -> Result<Save, &'static str> {
        if let Submission::RetryAdd(attempt) = &dialog.phase {
            return Ok(Save::Send(IssueEvidenceWrite::Add(attempt.clone(), true)));
        }
        if !self.can_add_issue_evidence() {
            return Err("You can no longer change this evidence.");
        }
        let attempt = match &dialog.phase {
            Submission::AddAgain(attempt) => Arc::new(attempt.as_new()),
            _ => {
                let count = draft.screenshots.len();
                check_capacity(count)?;
                let values = draft.values(cx);
                let fields = IssueEvidenceFields::new(
                    &values.title,
                    &values.note,
                    &values.pull_request,
                    &values.commit,
                )?;
                check_content(fields.note(), count)?;
                Arc::new(AddAttempt::new(fields))
            }
        };
        Ok(Save::Send(IssueEvidenceWrite::Add(attempt, false)))
    }

    fn writable_evidence_entry(&self, issue: &str, id: &str) -> Result<&Entry, &'static str> {
        let entry = self
            .issue_evidence_entry(id)
            .filter(|entry| self.can_edit_issue_evidence(entry))
            .ok_or("You can no longer change this evidence.")?;
        if self.issue_evidence.writes.uploads.sending(issue, id) {
            return Err("Wait for the current screenshot upload to finish.");
        }
        Ok(entry)
    }
}

fn check_capacity(count: usize) -> Result<(), &'static str> {
    if count > MAX_ISSUE_EVIDENCE_IMAGES {
        return Err("Keep at most 12 screenshots per evidence entry.");
    }
    Ok(())
}

fn check_content(note: Option<&str>, count: usize) -> Result<(), &'static str> {
    if note.is_none() && count == 0 {
        return Err("Add a note or at least one screenshot.");
    }
    Ok(())
}

fn save_edit(id: &str, version: u32, changes: IssueEvidenceChanges) -> Save {
    if changes.is_empty() {
        Save::Unchanged(id.into())
    } else {
        Save::Send(IssueEvidenceWrite::Edit(id.into(), version, changes))
    }
}
