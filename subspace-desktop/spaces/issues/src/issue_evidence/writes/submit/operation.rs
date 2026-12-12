use gpui_kit::Context;
use subspace_api_client::{
    Error,
    issue_evidence::{
        IssueEvidence, IssueEvidenceChanges, IssueEvidenceFields, MAX_ISSUE_EVIDENCE_IMAGES,
    },
};

use super::IssueEvidenceScope;
use crate::{
    Issues,
    issue_evidence::{
        Entry,
        dialog::{IssueEvidenceDialog, IssueEvidenceDraft, IssueEvidenceForm},
    },
};

pub(super) enum IssueEvidenceWrite {
    Add(IssueEvidenceFields),
    Edit(String, u32, IssueEvidenceChanges),
    Keep(String),
    Remove(String, u32),
    RemoveImage(String, String),
}

impl IssueEvidenceWrite {
    pub(super) fn send(&self, scope: &IssueEvidenceScope) -> Result<IssueEvidence, Error> {
        if !scope.active() {
            return Err(Error::NotFound);
        }
        let issue = &scope.issue;
        scope.hub.call(|client| match self {
            Self::Add(fields) => client.add_issue_evidence(issue, fields),
            Self::Edit(id, version, fields) => {
                client.edit_issue_evidence(issue, id, *version, fields)
            }
            Self::Remove(id, version) => client.remove_issue_evidence(issue, id, *version),
            Self::Keep(_) => Err(Error::InvalidRequest),
            Self::RemoveImage(id, image) => client.remove_issue_evidence_image(issue, id, image),
        })
    }

    pub(super) fn removal(&self) -> Option<(&str, Option<&str>)> {
        match self {
            Self::Remove(id, _) => Some((id, None)),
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
    ) -> Result<IssueEvidenceWrite, &'static str> {
        let entry = dialog
            .form
            .entry()
            .and_then(|id| self.issue_evidence_entry(id));
        if dialog.form.entry().is_some()
            && !entry.is_some_and(|entry| self.can_edit_issue_evidence(entry))
            || dialog.form.entry().is_none() && !self.can_add_issue_evidence()
        {
            return Err("You can no longer change this evidence.");
        }
        if entry.is_some_and(|row| {
            self.issue_evidence
                .writes
                .uploads
                .sending(&row.data.issue_id, &row.data.id)
        }) {
            return Err("Wait for the current screenshot upload to finish.");
        }
        match &dialog.form {
            IssueEvidenceForm::Edit(draft) => {
                let occupied = entry.map_or(0, |row| {
                    row.data.media.len()
                        + self
                            .issue_evidence
                            .writes
                            .uploads
                            .count(&row.data.issue_id, &row.data.id)
                });
                save_draft(draft, entry, occupied, dialog.version, cx)
            }
            IssueEvidenceForm::Remove {
                entry,
                image: Some(image),
                ..
            } => Ok(IssueEvidenceWrite::RemoveImage(
                entry.clone(),
                image.clone(),
            )),
            IssueEvidenceForm::Remove { entry, .. } => Ok(IssueEvidenceWrite::Remove(
                entry.clone(),
                dialog.version.ok_or("Reload this evidence to continue.")?,
            )),
        }
    }
}

fn save_draft(
    draft: &IssueEvidenceDraft,
    entry: Option<&Entry>,
    occupied: usize,
    version: Option<u32>,
    cx: &Context<Issues>,
) -> Result<IssueEvidenceWrite, &'static str> {
    let count = occupied + draft.screenshots.len();
    if count > MAX_ISSUE_EVIDENCE_IMAGES {
        return Err("Keep at most 12 screenshots per evidence entry.");
    }
    let fields = draft.fields(cx)?;
    let note = match (entry, &draft.basis) {
        (Some(row), Some(original)) if original.note.as_deref() == fields.note() => {
            row.data.note.as_deref()
        }
        _ => fields.note(),
    };
    if note.is_none() && count == 0 {
        return Err("Add a note or at least one screenshot.");
    }
    let Some(original) = &draft.basis else {
        return Ok(IssueEvidenceWrite::Add(fields));
    };
    let edits = fields.changes_since(original);
    if edits.is_empty() {
        return Ok(IssueEvidenceWrite::Keep(original.id.clone()));
    }
    Ok(IssueEvidenceWrite::Edit(
        original.id.clone(),
        version.ok_or("Reload this evidence to continue.")?,
        edits,
    ))
}
