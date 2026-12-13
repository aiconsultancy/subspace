mod model;
pub(super) use model::{IssueEvidenceDialog, IssueEvidenceDraft, IssueEvidenceForm, Submission};

use gpui_kit::{
    AnyElement, App, ClipboardItem, Context, InteractiveElement as _, IntoElement,
    ParentElement as _, Role, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _,
    Window,
    component::{Disableable as _, FocusTrapElement as _, input::Paste, v_flex},
};
use subspace_framework::{
    dashboard::{
        Tokens,
        action::{Intent, action_button, dialog_button},
        dialog::{self, DialogWidth},
        fields::{self, InputRole},
    },
    lucide::IconName,
};

use super::screenshots::{IssueEvidenceScreenshot, draft_rows};
use crate::Issues;

const CONTEXT: &str = "IssueEvidenceDialog";

gpui_kit::actions!(issue_evidence, [Dismiss]);

pub(crate) fn bind_keys(cx: &mut App) {
    use gpui_kit::KeyBinding;
    cx.bind_keys([
        KeyBinding::new("escape", Dismiss, Some(CONTEXT)),
        KeyBinding::new("cmd-v", Paste, Some(CONTEXT)),
        KeyBinding::new("ctrl-v", Paste, Some(CONTEXT)),
    ]);
}

pub(crate) fn render(
    board: &Issues,
    tokens: &Tokens,
    window: &mut Window,
    cx: &mut Context<Issues>,
) -> Option<AnyElement> {
    let offline = board.issue_evidence_offline();
    let refreshing = board.evidence_pending();
    let pending = board.issue_evidence.writes.dialog.as_ref()?;
    if matches!(pending.phase, Submission::Conflict) && !refreshing && board.can_edit_issue() {
        cx.defer_in(window, Issues::refresh_issue_evidence_conflict);
    }
    let title = pending.form.title();
    let frame = dialog::frame(tokens, DialogWidth::D600, title.clone())
        .id("issue-evidence-dialog")
        .key_context(CONTEXT)
        .on_action(cx.listener(|this, _: &Dismiss, window, cx| {
            this.dismiss_issue_evidence_dialog(window, cx);
        }))
        .role(Role::Dialog)
        .aria_label(title)
        .test_support()
        .focus_trap("issue-evidence-dialog", &pending.focus)
        .on_action(cx.listener(|this, _: &Paste, _, cx| {
            if let Some(item) = cx.read_from_clipboard() {
                this.paste_issue_evidence(&item, cx);
            }
            cx.stop_propagation();
        }))
        .child(
            v_flex()
                .id("issue-evidence-dialog-body")
                .min_h_0()
                .overflow_y_scroll()
                .gap_3()
                .child(body(board, pending, tokens, cx))
                .children(pending.notice.as_ref().map(|notice| {
                    fields::field_error(tokens, "issue-evidence-save-notice", notice)
                }))
                .children(
                    (matches!(pending.phase, Submission::Conflict) && (offline || !refreshing))
                        .then(|| conflict_retry(offline, cx)),
                ),
        )
        .child(footer(pending, cx));
    Some(dialog::backdrop(tokens, frame))
}

fn conflict_retry(offline: bool, cx: &mut Context<Issues>) -> impl IntoElement {
    action_button(
        "issue-evidence-reload-version",
        Intent::Quiet,
        Some(IconName::RefreshCw),
        if offline {
            "Reload issue"
        } else {
            "Retry refresh"
        },
    )
    .on_click(cx.listener(move |this, _, _, cx| {
        if offline {
            this.reload_detail(cx);
        } else {
            this.read_issue_evidence(cx);
        }
    }))
}

fn body(
    board: &Issues,
    pending: &IssueEvidenceDialog,
    tokens: &Tokens,
    cx: &mut Context<Issues>,
) -> AnyElement {
    match &pending.form {
        IssueEvidenceForm::Add(draft) | IssueEvidenceForm::Edit { draft, .. } => {
            editor(board, draft, pending, tokens, cx)
        }
        IssueEvidenceForm::RemoveImage { .. } => fields::note(
            tokens,
            "The screenshot will be removed from this evidence entry.",
        )
        .into_any_element(),
        IssueEvidenceForm::RemoveEntry { .. } => fields::note(
            tokens,
            "The evidence entry and its screenshots will be removed from this issue.",
        )
        .into_any_element(),
    }
}

fn editor(
    board: &Issues,
    draft: &IssueEvidenceDraft,
    pending: &IssueEvidenceDialog,
    tokens: &Tokens,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let locked = pending.fields_locked();
    let weak = board.weak.clone();
    let paste = move |item: &ClipboardItem, _: &mut Window, cx: &mut App| {
        weak.update(cx, |this, cx| this.paste_issue_evidence(item, cx))
            .unwrap_or(false)
    };
    let input = |state, label| {
        fields::form_field(
            label,
            fields::input(state, InputRole::Configuration, label)
                .disabled(locked)
                .on_paste(paste.clone()),
        )
    };
    v_flex()
        .gap_3()
        .child(input(&draft.title, "What does it show?"))
        .child(fields::form_field(
            "Notes",
            fields::textarea(&draft.note, "Notes")
                .disabled(locked)
                .on_paste(paste.clone()),
        ))
        .child(draft_rows(draft, locked, &pending.focus, tokens, cx))
        .child(input(&draft.pull_request, "Pull request URL"))
        .child(input(&draft.commit, "Commit SHA"))
        .into_any_element()
}

fn footer(pending: &IssueEvidenceDialog, cx: &mut Context<Issues>) -> impl IntoElement {
    let removal = pending.form.draft().is_none();
    let (label, progress, icon, intent) = if removal {
        ("Remove", "Removing…", IconName::Trash, Intent::Reject)
    } else {
        let (label, icon) = match pending.phase {
            Submission::RetryAdd(_) => ("Retry", IconName::RefreshCw),
            Submission::AddAgain(_) => ("Add as new evidence", IconName::Plus),
            _ => ("Save", IconName::Check),
        };
        (label, "Saving…", icon, Intent::Primary)
    };
    dialog::footer()
        .child(
            dialog_button(
                "issue-evidence-cancel",
                Intent::Neutral,
                Some(IconName::X),
                "Cancel",
            )
            .disabled(matches!(pending.phase, Submission::Saving))
            .on_click(cx.listener(|this, _, window, cx| {
                this.dismiss_issue_evidence_dialog(window, cx);
            })),
        )
        .child(
            dialog_button(
                "issue-evidence-submit",
                intent,
                Some(icon),
                if matches!(pending.phase, Submission::Saving) {
                    progress
                } else {
                    label
                },
            )
            .disabled(pending.blocked())
            .on_click(cx.listener(|this, _, window, cx| this.submit_issue_evidence(window, cx))),
        )
}
