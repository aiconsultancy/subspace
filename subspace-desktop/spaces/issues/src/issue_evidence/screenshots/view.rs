use gpui_kit::{
    AnyElement, Context, FocusHandle, IntoElement, ParentElement as _, Styled as _,
    component::{Disableable as _, v_flex},
};
use subspace_api_client::Error;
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
    UploadState,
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
        let button = action_button(
            format!("issue-evidence-discard-draft:{id}"),
            Intent::Quiet,
            Some(IconName::X),
            "Remove",
        )
        .disabled(saving)
        .on_click(cx.listener(move |this, _, _, cx| {
            if let Some((_, draft)) = this.issue_evidence_draft_mut() {
                draft.screenshots.retain(|image| image.id != id);
                cx.notify();
            }
        }));
        rows = rows.child(layout(
            ("issue-evidence-draft-image", &id.to_string()),
            screenshot.file.declaration.file_name(),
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
    let editable = board.can_edit_issue_evidence(entry);
    rows.iter()
        .filter(|row| row.issue == entry.data.issue_id && row.entry == entry.data.id)
        .map(|row| {
            let id = row.screenshot.id;
            let mut actions = Vec::new();
            if editable && row.state.failed() {
                actions.push(
                    action_button(
                        format!("issue-evidence-retry-upload:{id}"),
                        Intent::Neutral,
                        Some(IconName::RefreshCw),
                        "Retry",
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.retry_issue_evidence_screenshot(id, cx)
                    }))
                    .into_any_element(),
                );
                actions.push(
                    action_button(
                        format!("issue-evidence-dismiss-upload:{id}"),
                        Intent::Quiet,
                        Some(IconName::X),
                        "Dismiss",
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.issue_evidence.writes.uploads.remove(id);
                        cx.notify();
                    }))
                    .into_any_element(),
                );
            }
            let status = match row.state {
                UploadState::Queued => "Waiting to upload".into(),
                UploadState::Sending => "Uploading…".into(),
                UploadState::Paused => "Upload paused.".into(),
                UploadState::Failed(Error::UnexpectedStatus(409)) => {
                    "The entry has reached its screenshot limit.".into()
                }
                UploadState::Failed(Error::UnexpectedStatus(code @ (400 | 413 | 415 | 422))) => {
                    format!("The service refused this screenshot ({code}).")
                }
                UploadState::Failed(error) => error.to_string(),
            };
            layout(
                ("issue-evidence-upload", &id.to_string()),
                row.screenshot.file.declaration.file_name(),
                status,
                actions,
                tokens,
            )
            .into_any_element()
        })
        .collect::<Vec<_>>()
        .into_iter()
}

// qual:allow(coupling, oi) reason: "Screenshot palette commands use the same scoped handlers as the upload rows."
impl Issues {
    pub(in crate::issue_evidence) fn issue_evidence_upload_commands(
        &self,
    ) -> Vec<subspace_framework::dashboard::PaletteCommand> {
        use subspace_framework::dashboard::{PaletteCommand, PaletteOption, SubList};
        let Some(key) = &self.issue_view.issue_evidence.key else {
            return Vec::new();
        };
        let options: Vec<_> = self
            .issue_evidence
            .writes
            .uploads
            .rows
            .iter()
            .filter(|row| {
                row.issue == key.issue
                    && row.state.failed()
                    && self
                        .issue_evidence_entry(&row.entry)
                        .is_some_and(|entry| self.can_edit_issue_evidence(entry))
            })
            .map(|row| {
                PaletteOption::new(
                    row.screenshot.id.to_string(),
                    row.screenshot.file.declaration.file_name().to_owned(),
                )
            })
            .collect();
        if options.is_empty() {
            return Vec::new();
        }
        [
            (
                "Retry evidence screenshot upload…",
                Issues::retry_issue_evidence_screenshot
                    as fn(&mut Issues, u64, &mut Context<Issues>),
            ),
            ("Dismiss evidence screenshot upload…", |this, id, cx| {
                this.issue_evidence.writes.uploads.remove(id);
                cx.notify();
            }),
        ]
        .into_iter()
        .map(|(label, run)| {
            let weak = self.weak.clone();
            PaletteCommand::sub(
                label,
                SubList::new("Screenshot upload", options.clone(), move |id, _, cx| {
                    if let Ok(id) = id.parse() {
                        _ = weak.update(cx, |this, cx| run(this, id, cx));
                    }
                }),
            )
        })
        .collect()
    }
}
