use gpui_kit::base::TestTextExt as _;
use gpui_kit::component::{ActiveTheme as _, h_flex, tooltip::Tooltip, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, Context, Div, FontWeight, InteractiveElement as _, IntoElement,
    ParentElement as _, Role, SharedString, StatefulInteractiveElement as _, Styled as _,
    TestSupportExt as _, div,
};
use subspace_api_client::{issue_evidence::IssueEvidence, model::PullRequest};
use subspace_framework::{
    dashboard::{
        Tokens,
        action::{ActionState, Intent, action_button},
        feedback, links,
        row_menu::MenuChat,
    },
    lucide::IconName,
};

use super::{Entry, EvidenceNotice, screenshots::upload_rows};
use crate::{
    Issues,
    media::view::{TilePlacement, tile},
    view::issue::{format_date, panel},
};

const SHORT_COMMIT_LENGTH: usize = 7;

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
                        panel.child(retry(issues.evidence_pending(), tokens, cx))
                    })
                    .when(issues.can_add_issue_evidence(), |panel| {
                        panel.child(add(issues, cx))
                    }),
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
        .child(
            h_flex()
                .min_w_0()
                .flex_wrap()
                .items_baseline()
                .justify_between()
                .gap_x_3()
                .gap_y_1()
                .child(
                    div()
                        .min_w_0()
                        .text_size(tokens.row_font)
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(tokens.fg_strong)
                        .child(data.title.clone()),
                )
                .child(byline(issues, data, tokens, cx))
                .when(issues.can_edit_issue_evidence(entry), |header| {
                    header.child(entry_actions(entry, cx))
                }),
        )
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
                        .filter(|_| issues.can_edit_issue_evidence(entry))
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

fn byline(issues: &Issues, data: &IssueEvidence, tokens: &Tokens, cx: &App) -> Div {
    let mut name = data.created_by.attribution();
    if let Some(crew) = &data.relayed_crew {
        name.push_str(&format!(" for {} ({})", crew.name, crew.model));
    }
    h_flex()
        .min_w_0()
        .flex_wrap()
        .items_baseline()
        .gap_1()
        .text_size(tokens.secondary_size())
        .text_color(tokens.muted)
        .child(format!("{name} · {}", format_date(&data.created_at)))
        .children(
            data.pull_request_url
                .as_ref()
                .and_then(|url| pull_request(url, &data.id, linked_pull_requests(issues), tokens)),
        )
        .children(data.commit_sha.as_ref().map(|sha| {
            let short =
                SharedString::from(sha.get(..SHORT_COMMIT_LENGTH).unwrap_or(sha).to_owned());
            let full = sha.clone();
            h_flex()
                .id(format!("issue-evidence-commit:{}", data.id))
                .role(Role::Label)
                .aria_label(format!("Commit {sha}"))
                .test_support()
                .gap_1()
                .child("· commit")
                .child(
                    div()
                        .font_family(cx.theme().mono_font_family.clone())
                        .child(short.clone().test_text(short)),
                )
                .tooltip(move |window, cx| Tooltip::new(full.clone()).build(window, cx))
        }))
}

fn linked_pull_requests(issues: &Issues) -> &[PullRequest] {
    issues
        .issue_view
        .snapshot
        .as_ref()
        .and_then(|issue| issue.pull_requests())
        .map_or(&[], |page| &page.items)
}

fn pull_request(url: &str, id: &str, linked: &[PullRequest], tokens: &Tokens) -> Option<Div> {
    let address = url::Url::parse(url)
        .ok()
        .filter(|url| url.scheme() == "https")?;
    let label = linked.iter().find(|pr| pr.url == url).map_or_else(
        || address[url::Position::BeforeHost..url::Position::AfterPath].to_owned(),
        |pr| format!("{}#{}", pr.repository.full_name, pr.number),
    );
    Some(h_flex().gap_1().child("·").child(links::external_marked(
        format!("issue-evidence-pr:{id}"),
        label,
        url.to_owned(),
        tokens,
    )))
}

fn retry(loading: bool, tokens: &Tokens, cx: &mut Context<Issues>) -> Div {
    let button = action_button(
        "issue-evidence-retry",
        Intent::Quiet,
        Some(IconName::RefreshCw),
        "Retry",
    )
    .on_click(cx.listener(|this, _, _, cx| this.retry_issue_evidence(cx)));
    v_flex()
        .gap_1()
        .child(feedback::empty_line(
            tokens,
            "issue-evidence-error",
            "Couldn’t load evidence",
        ))
        .child(if loading {
            ActionState::Busy.apply(button)
        } else {
            button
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

fn entry_actions(entry: &Entry, cx: &Context<Issues>) -> Div {
    let edit = entry.data.id.clone();
    let remove = edit.clone();
    h_flex()
        .gap_1()
        .child(
            action_button(
                format!("issue-evidence-edit:{edit}"),
                Intent::Quiet,
                Some(IconName::Pencil),
                "Edit",
            )
            .accessibility_label(format!("Edit evidence {}", entry.data.title))
            .track_focus(&entry.edit_focus)
            .on_click(cx.listener(move |this, _, window, cx| {
                this.open_issue_evidence_editor(Some(&edit), window, cx)
            })),
        )
        .child(
            action_button(
                format!("issue-evidence-remove:{remove}"),
                Intent::Quiet,
                Some(IconName::Trash),
                "Remove…",
            )
            .accessibility_label(format!("Remove evidence {}", entry.data.title))
            .track_focus(&entry.remove_focus)
            .on_click(cx.listener(move |this, _, window, cx| {
                this.open_issue_evidence_removal(&remove, None, window, cx)
            })),
        )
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
