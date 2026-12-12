use gpui_kit::{
    AnyElement, Context, FocusHandle, IntoElement, ParentElement as _, Styled as _,
    component::{Disableable as _, v_flex},
};
use subspace_framework::{
    dashboard::{
        Tokens,
        action::{Intent, action_button},
        fields,
    },
    lucide::IconName,
};

use super::{
    super::{Entry, dialog::IssueEvidenceDraft},
    Upload, UploadFailure, UploadState,
};
use crate::{Issues, media::files::uploads::layout};

pub(in crate::issue_evidence) fn draft_rows(
    draft: &IssueEvidenceDraft,
    saving: bool,
    origin: &FocusHandle,
    tokens: &Tokens,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let origin = origin.clone();
    let mut rows = v_flex().gap_2().min_w_0();
    for screenshot in &draft.screenshots {
        let id = screenshot.id;
        let file = screenshot.file.declaration.file_name();
        let button = action_button(
            format!("issue-evidence-discard-draft:{id}"),
            Intent::Quiet,
            Some(IconName::X),
            "Remove",
        )
        .accessibility_label(format!("Remove {file} from the draft"))
        .disabled(saving)
        .on_click(cx.listener(move |this, _, _, cx| {
            if let Some((_, draft)) = this.issue_evidence_draft_mut() {
                draft.screenshots.retain(|image| image.id != id);
                cx.notify();
            }
        }));
        rows = rows.child(layout(
            ("issue-evidence-draft-image", &id.to_string()),
            file,
            "Ready to upload".into(),
            vec![button.into_any_element()],
            tokens,
        ));
    }
    fields::form_field(
        "Screenshots",
        rows.children(
            draft.refusal.as_ref().map(|message| {
                fields::field_error(tokens, "issue-evidence-image-refusal", message)
            }),
        )
        .child(
            action_button(
                "issue-evidence-pick-screenshots",
                Intent::Neutral,
                Some(IconName::ImagePlus),
                if draft.preparing {
                    "Preparing…"
                } else {
                    "Choose screenshots…"
                },
            )
            .disabled(saving || draft.preparing)
            .on_click(cx.listener(move |_, _, _, cx| {
                Issues::pick_issue_evidence_screenshots(origin.clone(), cx)
            })),
        ),
    )
    .into_any_element()
}

pub(in crate::issue_evidence) fn upload_rows(
    board: &Issues,
    entry: &Entry,
    tokens: &Tokens,
    cx: &mut Context<Issues>,
) -> impl Iterator<Item = AnyElement> {
    let rows = &board.issue_evidence.writes.uploads.rows;
    let key = board.issue_view.issue_evidence.key.as_ref();
    let editable = board.can_edit_issue_evidence(entry);
    rows.iter()
        .filter(move |row| {
            key.is_some_and(|key| row.issue == key.issue) && row.entry == entry.data.id
        })
        .map(move |row| {
            layout(
                ("issue-evidence-upload", &row.screenshot.id.to_string()),
                row.screenshot.file.declaration.file_name(),
                upload_label(row.state),
                upload_actions(row, editable, cx),
                tokens,
            )
            .into_any_element()
        })
}

fn upload_actions(row: &Upload, editable: bool, cx: &mut Context<Issues>) -> Vec<AnyElement> {
    if !row.state.stopped() {
        return Vec::new();
    }
    let id = row.screenshot.id;
    let file = row.screenshot.file.declaration.file_name();
    let mut actions = Vec::new();
    if editable {
        actions.push(
            action_button(
                format!("issue-evidence-retry-upload:{id}"),
                Intent::Neutral,
                Some(IconName::RefreshCw),
                "Retry",
            )
            .accessibility_label(format!("Retry upload of {file}"))
            .on_click(
                cx.listener(move |this, _, _, cx| this.retry_issue_evidence_screenshot(id, cx)),
            )
            .into_any_element(),
        );
    }
    actions.push(
        action_button(
            format!("issue-evidence-dismiss-upload:{id}"),
            Intent::Quiet,
            Some(IconName::X),
            "Dismiss",
        )
        .accessibility_label(format!("Dismiss upload of {file}"))
        .on_click(cx.listener(move |this, _, _, cx| this.dismiss_issue_evidence_screenshot(id, cx)))
        .into_any_element(),
    );
    actions
}

fn upload_label(state: UploadState) -> String {
    match state {
        UploadState::Queued => "Waiting to upload".into(),
        UploadState::Sending => "Uploading…".into(),
        UploadState::Paused => "Upload paused.".into(),
        UploadState::Failed(UploadFailure::AtCapacity) => {
            "The entry has reached its screenshot limit.".into()
        }
        UploadState::Failed(UploadFailure::Refused(code)) => {
            format!("The service refused this screenshot ({code}).")
        }
        UploadState::Failed(UploadFailure::MissingIssue | UploadFailure::MissingEntry) => {
            "This record is unavailable.".into()
        }
        UploadState::Failed(UploadFailure::NoPermission) => {
            "You do not have permission to read this record.".into()
        }
        UploadState::Failed(UploadFailure::Unsupported) => {
            "Writing evidence is unavailable on this service.".into()
        }
        UploadState::Failed(UploadFailure::Failed(error)) => error.to_string(),
    }
}
