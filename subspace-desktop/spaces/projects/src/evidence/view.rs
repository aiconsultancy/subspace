use std::collections::HashMap;

use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, Context, Div, FontWeight, InteractiveElement as _, IntoElement,
    ParentElement as _, Stateful, Styled as _, TestSupportExt as _, WeakEntity, div,
};
use subspace_api_client::project_evidence::{
    ProjectEvidence, ProjectEvidenceGroup, ProjectEvidenceGroupBy, ProjectEvidenceIssue,
    ProjectEvidenceSummary,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    feedback, truncated, workspace,
};
use subspace_framework::lucide::IconName;

use super::thumbnails;
use crate::{
    Projects, Tab,
    view::{date_label, linked_issues::issue_heading},
};

pub(crate) fn filter_units(
    board: &Projects,
    owner: &WeakEntity<Projects>,
) -> Option<[subspace_framework::dashboard::overflow_toolbar::OverflowUnit; 2]> {
    (board.tab == Tab::Evidence && board.milestone_pages.detail.is_none())
        .then(|| board.evidence.filters.units(owner))
}

pub(crate) fn render(board: &Projects, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    let evidence = &board.evidence;
    if let Some(page) = &evidence.page {
        return results(board, page, tokens, cx);
    }
    if evidence.task.is_none()
        && let Some(error) = evidence.error
    {
        return v_flex()
            .gap_2()
            .child(page_message(
                "project-evidence-error",
                format!("Couldn’t load project evidence. {error}"),
                tokens,
            ))
            .child(
                action_button(
                    "project-evidence-retry",
                    Intent::Neutral,
                    Some(IconName::RefreshCw),
                    "Retry",
                )
                .on_click(cx.listener(|board, _, _, cx| board.refresh_evidence(cx))),
            )
            .into_any_element();
    }
    page_message(
        "project-evidence-loading",
        "Loading project evidence…",
        tokens,
    )
    .into_any_element()
}

fn page_message(
    id: &'static str,
    text: impl Into<gpui_kit::SharedString>,
    tokens: &Tokens,
) -> impl IntoElement {
    feedback::empty_line(tokens, format!("{id}-text"), text)
        .id(id)
        .test_support()
}

fn results(
    board: &Projects,
    page: &ProjectEvidence,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let mut rows: HashMap<&str, Vec<&ProjectEvidenceIssue>> = HashMap::new();
    for issue in &page.items {
        rows.entry(&issue.group_key).or_default().push(issue);
    }
    v_flex()
        .min_w_0()
        .gap_4()
        .child(
            div()
                .text_sm()
                .text_color(tokens.muted)
                .child(summary_line(&page.summary)),
        )
        .children(page.groups.iter().filter_map(|group| {
            let issues = rows.remove(group.key.as_str())?;
            Some(group_view(board, group, issues, tokens, cx))
        }))
        .children(page.items.is_empty().then(|| {
            page_message(
                "project-evidence-empty",
                "No issues with evidence match these filters.",
                tokens,
            )
        }))
        .children(page.next_cursor.as_ref().map(|_| load_more(board, cx)))
        .into_any_element()
}

fn load_more(board: &Projects, cx: &Context<Projects>) -> impl IntoElement {
    let pending = board.evidence.task.is_some();
    let label = if pending {
        "Loading issues…"
    } else {
        "Load more issues"
    };
    action_button("project-evidence-more", Intent::Quiet, None, label)
        .disabled(pending)
        .on_click(cx.listener(|board, _, _, cx| {
            if let Some(read) = board.evidence.read_more() {
                board.read_evidence(read, cx);
            }
        }))
}

fn group_view(
    board: &Projects,
    group: &ProjectEvidenceGroup,
    issues: Vec<&ProjectEvidenceIssue>,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Div {
    let id = format!("project-evidence-group:{}", group.key);
    let label = group_label(group, board.evidence.filters.group_by);
    v_flex()
        .min_w_0()
        .child(
            h_flex()
                .id(id.clone())
                .test_support()
                .min_w_0()
                .gap_3()
                .justify_between()
                .pb_2()
                .font_weight(FontWeight::SEMIBOLD)
                .child(truncated::text(format!("{id}:title"), label))
                .child(
                    div()
                        .flex_shrink_0()
                        .text_sm()
                        .text_color(tokens.muted)
                        .child(format!(
                            "{} of {}",
                            group.issues_with_evidence,
                            issue_count(group.issues_total),
                        )),
                ),
        )
        .children(
            issues
                .into_iter()
                .map(|issue| row(board, issue, tokens, cx)),
        )
}

fn group_label(group: &ProjectEvidenceGroup, mode: ProjectEvidenceGroupBy) -> String {
    match mode {
        ProjectEvidenceGroupBy::Tracker => group.tracker.as_ref().map_or_else(
            || "No tracker".into(),
            |tracker| format!("{} · {}", tracker.identifier, tracker.title),
        ),
        ProjectEvidenceGroupBy::Milestone => group
            .milestone
            .as_ref()
            .map_or_else(|| "No milestone".into(), |milestone| milestone.name.clone()),
        ProjectEvidenceGroupBy::None => "All issues".into(),
    }
}

fn row(
    board: &Projects,
    issue: &ProjectEvidenceIssue,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> impl IntoElement {
    v_flex()
        .id(format!("project-evidence-row:{}", issue.identifier))
        .test_support()
        .min_w_0()
        .gap_2()
        .py_3()
        .border_t_1()
        .border_color(tokens.line)
        .child(issue_heading(
            "project-evidence-issue",
            (&issue.identifier, &issue.title, &issue.state),
            tokens,
            cx,
        ))
        .child(
            div().min_w_0().text_sm().child(
                issue
                    .evidence
                    .iter()
                    .map(|entry| entry.title.as_str())
                    .collect::<Vec<_>>()
                    .join(" · "),
            ),
        )
        .child(
            h_flex().flex_wrap().gap_2().children(
                issue
                    .evidence
                    .iter()
                    .flat_map(|entry| entry.screenshots())
                    .map(|media| thumbnails::render(board, media, &issue.identifier, tokens, cx)),
            ),
        )
        .child(
            div()
                .text_sm()
                .text_color(tokens.muted)
                .child(byline(issue)),
        )
}

const DATE_LENGTH: usize = "YYYY-MM-DD".len();

fn byline(issue: &ProjectEvidenceIssue) -> String {
    let date = date_label(issue.latest_evidence_at.get(..DATE_LENGTH));
    let count = item_count(issue.evidence_count);
    match issue.evidence.first() {
        Some(latest) => format!("{count} · {date} · {}", latest.created_by.fact_label()),
        None => format!("{count} · {date}"),
    }
}

pub(crate) fn inspector(summary: &ProjectEvidenceSummary, cx: &App) -> Stateful<Div> {
    workspace::section("Evidence", cx)
        .child(
            workspace::fact(
                "With evidence",
                issue_count(summary.issues_with_evidence),
                cx,
            )
            .test_support(),
        )
        .child(workspace::fact("Items", summary.entries.to_string(), cx).test_support())
        .child(
            workspace::fact(
                "Done, none",
                issue_count(summary.completed_without_evidence),
                cx,
            )
            .test_support(),
        )
}

pub(crate) fn issue_count(count: u32) -> String {
    if count == 1 {
        "1 issue".into()
    } else {
        format!("{count} issues")
    }
}

fn item_count(count: u32) -> String {
    if count == 1 {
        "1 item".into()
    } else {
        format!("{count} items")
    }
}

fn summary_line(summary: &ProjectEvidenceSummary) -> String {
    let with_evidence = issue_count(summary.issues_with_evidence);
    let entries = item_count(summary.entries);
    let missing = summary.completed_without_evidence;
    let gaps = if missing == 1 {
        "1 completed issue has none".into()
    } else {
        format!("{missing} completed issues have none")
    };
    format!("{with_evidence} with evidence · {entries} · {gaps}")
}
