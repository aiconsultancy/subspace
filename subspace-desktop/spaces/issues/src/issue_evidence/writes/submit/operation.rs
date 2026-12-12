use gpui_kit::Context;
use subspace_api_client::{
    Error,
    issue_evidence::{
        IssueEvidence, IssueEvidenceChanges, IssueEvidenceFields, MAX_ISSUE_EVIDENCE_IMAGES,
    },
};

use super::{IssueEvidenceScope, Outcome};
use crate::{
    Issues,
    issue_evidence::{
        Entry,
        dialog::{IssueEvidenceDialog, IssueEvidenceForm},
    },
};

pub(super) enum IssueEvidenceWrite {
    Add(IssueEvidenceFields),
    Edit(String, u32, IssueEvidenceChanges),
    RemoveEntry(String, u32),
    RemoveImage(String, String),
}

pub(super) enum Save {
    Unchanged(String),
    Send(IssueEvidenceWrite),
}

impl IssueEvidenceWrite {
    pub(super) fn send(&self, scope: &IssueEvidenceScope) -> Outcome<Result<IssueEvidence, Error>> {
        if !scope.active() {
            return Outcome::Inactive;
        }
        let issue = &scope.issue;
        Outcome::Done(scope.hub.call(|client| match self {
            Self::Add(fields) => client.add_issue_evidence(issue, fields),
            Self::Edit(id, version, fields) => {
                client.edit_issue_evidence(issue, id, *version, fields)
            }
            Self::RemoveEntry(id, version) => client.remove_issue_evidence(issue, id, *version),
            Self::RemoveImage(id, image) => client.remove_issue_evidence_image(issue, id, image),
        }))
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
        dialog: &IssueEvidenceDialog,
        cx: &Context<Self>,
    ) -> Result<Save, &'static str> {
        match &dialog.form {
            IssueEvidenceForm::Add(draft) => {
                if !self.can_add_issue_evidence() {
                    return Err("You can no longer change this evidence.");
                }
                let count = draft.screenshots.len();
                check_capacity(count)?;
                let fields = draft.fields(cx)?;
                check_content(fields.note(), count)?;
                Ok(Save::Send(IssueEvidenceWrite::Add(fields)))
            }
            IssueEvidenceForm::Edit {
                draft,
                entry,
                basis,
                version,
            } => {
                let row = self.writable_evidence_entry(entry)?;
                let uploads = &self.issue_evidence.writes.uploads;
                let count = row.data.media.len()
                    + uploads.count(&row.data.issue_id, entry)
                    + draft.screenshots.len();
                check_capacity(count)?;
                let fields = draft.fields(cx)?;
                let note = if basis.note() == fields.note() {
                    row.data.note.as_deref()
                } else {
                    fields.note()
                };
                check_content(note, count)?;
                Ok(save_draft(entry, fields, basis, *version))
            }
            IssueEvidenceForm::RemoveImage { entry, image, .. } => {
                self.writable_evidence_entry(entry)?;
                Ok(Save::Send(IssueEvidenceWrite::RemoveImage(
                    entry.clone(),
                    image.clone(),
                )))
            }
            IssueEvidenceForm::RemoveEntry { entry, version, .. } => {
                self.writable_evidence_entry(entry)?;
                Ok(Save::Send(IssueEvidenceWrite::RemoveEntry(
                    entry.clone(),
                    *version,
                )))
            }
        }
    }

    fn writable_evidence_entry(&self, id: &str) -> Result<&Entry, &'static str> {
        let entry = self
            .issue_evidence_entry(id)
            .filter(|entry| self.can_edit_issue_evidence(entry))
            .ok_or("You can no longer change this evidence.")?;
        if self
            .issue_evidence
            .writes
            .uploads
            .sending(&entry.data.issue_id, id)
        {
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

fn save_draft(
    id: &str,
    fields: IssueEvidenceFields,
    basis: &IssueEvidenceFields,
    version: u32,
) -> Save {
    let edits = fields.changes_since(basis);
    if edits.is_empty() {
        Save::Unchanged(id.into())
    } else {
        Save::Send(IssueEvidenceWrite::Edit(id.into(), version, edits))
    }
}
