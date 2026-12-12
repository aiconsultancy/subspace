mod header;

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Div, InteractiveElement as _, IntoElement, ParentElement as _,
    StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use header::header;
use subspace_framework::{
    dashboard::{
        Tokens,
        action::{ActionState, Intent, action_button},
        feedback,
        row_menu::MenuChat,
    },
    lucide::IconName,
};

use super::{Entry, EvidenceNotice, screenshots::upload_rows};
use crate::{
    Issues,
    media::view::{TilePlacement, tile},
    view::issue::panel,
};

pub(crate) fn section(
    issues: &Issues,
    tokens: &Tokens,
    cx: &mut Context<Issues>,
) -> Option<AnyElement> {
    let rows = issues.issue_evidence_rows().unwrap_or_default();
    let read = &issues.issue_view.issue_evidence;
    if !issues.has_issue_evidence_section() {
        return None;
    }
    let heading = if rows.is_empty() {
        "Evidence".to_owned()
    } else {
        format!("Evidence · {}", rows.len())
    };
    Some(
        div()
            .id("issue-evidence")
            .aria_label(heading.clone())
            .test_support()
            .track_focus(&issues.issue_evidence.focus)
            .child(
                panel::section(heading, IconName::FileCheck, !rows.is_empty(), tokens)
                    .child(
                        v_flex().min_w_0().children(
                            rows.iter()
                                .enumerate()
                                .map(|(index, entry)| row(issues, entry, index > 0, tokens, cx)),
                        ),
                    )
                    .when(read.notice == EvidenceNotice::Failed, |panel| {
                        panel.child(retry(issues, tokens, cx))
                    })
                    .when(
                        issues.can_open_issue_evidence_dialog() && issues.can_add_issue_evidence(),
                        |panel| panel.child(add(issues, cx)),
                    ),
            )
            .into_any_element(),
    )
}

fn row(
    issues: &Issues,
    entry: &Entry,
    divided: bool,
    tokens: &Tokens,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let data = &entry.data;
    v_flex()
        .id(format!("issue-evidence-entry:{}", data.id))
        .aria_label(data.title.clone())
        .test_support()
        .min_w_0()
        .gap_2()
        .py_2()
        .when(divided, |row| row.border_t_1().border_color(tokens.hair))
        .child(header(issues, entry, tokens, cx))
        .children(entry.note.as_ref().map(|note| {
            crate::documents::issue_markdown(
                format!("issue-evidence-note:{}", data.id),
                note.clone(),
                cx,
            )
            .chat(MenuChat::Off)
        }))
        .when(!entry.images.is_empty(), |row| {
            row.child(screenshots(issues, entry, cx))
        })
        .children(upload_rows(issues, entry, tokens, cx))
        .into_any_element()
}

fn screenshots(issues: &Issues, entry: &Entry, cx: &mut Context<Issues>) -> Div {
    let can_remove =
        issues.can_open_issue_evidence_dialog() && issues.can_edit_issue_evidence(entry);
    h_flex()
        .flex_wrap()
        .gap_2()
        .children(entry.images.iter().map(|image| {
            v_flex()
                .gap_1()
                .child(tile(
                    issues,
                    image.media.clone(),
                    &image.alt_text,
                    TilePlacement::Evidence(&entry.data.id),
                    cx,
                ))
                .children(
                    entry
                        .image_actions
                        .get(&image.media.media_id)
                        .filter(|_| can_remove)
                        .map(|focus| {
                            image_action(
                                &entry.data.id,
                                &image.media.media_id,
                                &image.alt_text,
                                focus,
                                cx,
                            )
                        }),
                )
        }))
}

fn retry(issues: &Issues, tokens: &Tokens, cx: &mut Context<Issues>) -> Div {
    let button = action_button(
        "issue-evidence-retry",
        Intent::Quiet,
        Some(IconName::RefreshCw),
        "Retry",
    )
    .on_click(cx.listener(|this, _, _, cx| this.read_issue_evidence(cx)));
    v_flex()
        .gap_1()
        .child(feedback::empty_line(
            tokens,
            "issue-evidence-error",
            "Couldn’t load evidence",
        ))
        .when(!issues.issue_evidence_offline(), |panel| {
            panel.child(if issues.evidence_pending() {
                ActionState::Busy.apply(button)
            } else {
                button
            })
        })
}

fn add(issues: &Issues, cx: &Context<Issues>) -> impl IntoElement {
    action_button(
        "issue-evidence-add",
        Intent::Quiet,
        Some(IconName::Plus),
        "Add evidence",
    )
    .track_focus(&issues.issue_evidence.writes.add_focus)
    .on_click(cx.listener(|this, _, window, cx| this.open_issue_evidence_editor(None, window, cx)))
}

fn image_action(
    entry: &str,
    image: &str,
    name: &str,
    focus: &gpui_kit::FocusHandle,
    cx: &Context<Issues>,
) -> impl IntoElement {
    let entry = entry.to_owned();
    let image = image.to_owned();
    action_button(
        format!("issue-evidence-remove-image:{image}"),
        Intent::Quiet,
        Some(IconName::Trash),
        "Remove…",
    )
    .accessibility_label(format!("Remove screenshot {name}"))
    .tooltip(format!("Remove screenshot {name}"))
    .track_focus(focus)
    .on_click(cx.listener(move |this, _, window, cx| {
        this.open_issue_evidence_removal(&entry, Some(&image), window, cx)
    }))
}
