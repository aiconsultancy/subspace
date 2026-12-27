mod summary;

use std::collections::HashMap;

use gpui_kit::base::ElementExt as _;
use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, Div, FontWeight, InteractiveElement as _, IntoElement, ParentElement as _,
    Styled as _, TestSupportExt as _, WeakEntity, div,
};
use subspace_api_client::project_evidence::{
    ProjectEvidence, ProjectEvidenceGroup, ProjectEvidenceGroupBy, ProjectEvidenceIssue,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    feedback, truncated,
};
use subspace_framework::lucide::IconName;

pub(crate) use summary::{inspector, issue_count};
use summary::{item_count, summary_line};

use super::{
    Read,
    thumbnails::{self, VisibleRequests},
};
use crate::{
    ProjectSection, Projects,
    view::{date_label, linked_issues::issue_heading},
};

pub(crate) fn filter_units(
    board: &Projects,
    owner: &WeakEntity<Projects>,
) -> Option<[subspace_framework::dashboard::overflow_toolbar::OverflowUnit; 2]> {
    (board.section == ProjectSection::Evidence && board.milestone_pages.detail.is_none())
        .then(|| board.evidence.filters.units(owner))
}

pub(crate) fn render(board: &Projects, tokens: &Tokens, cx: &Context<Projects>) -> AnyElement {
    let evidence = &board.evidence;
    if let Some(page) = evidence.report() {
        return results(board, page, tokens, cx);
    }
    if evidence.pending.is_none()
        && let Some(retry) = read_error(board, tokens, cx)
    {
        return retry.into_any_element();
    }
    page_message(
        "project-evidence-loading",
        "Loading project evidence…",
        tokens,
    )
    .into_any_element()
}

fn read_error(board: &Projects, tokens: &Tokens, cx: &Context<Projects>) -> Option<Div> {
    let (read, error) = board.evidence.error.as_ref()?;
    let message = match read {
        Read::More(_) => "Couldn’t load more issues.",
        Read::First | Read::Reprobe | Read::Refresh(_) => "Couldn’t load project evidence.",
    };
    let read = read.clone();
    Some(
        v_flex()
            .gap_2()
            .child(page_message(
                "project-evidence-error",
                format!("{message} {error}"),
                tokens,
            ))
            .child(
                action_button(
                    "project-evidence-retry",
                    Intent::Neutral,
                    Some(IconName::RefreshCw),
                    "Retry",
                )
                .disabled(board.evidence.pending.is_some())
                .on_click(
                    cx.listener(move |board, _, _, cx| board.read_evidence(read.clone(), cx)),
                ),
            ),
    )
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
    let view = Rows {
        board,
        tokens,
        cx,
        requests: thumbnails::visible_requests(board, cx),
    };
    let retry = read_error(board, tokens, cx);
    let paging_failed = matches!(board.evidence.error, Some((Read::First | Read::More(_), _)));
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
            Some(view.group(group, issues))
        }))
        .children(page.items.is_empty().then(|| {
            page_message(
                "project-evidence-empty",
                "No issues with evidence match these filters.",
                tokens,
            )
        }))
        .children(retry)
        .children((page.next_cursor.is_some() && !paging_failed).then(|| load_more(board, cx)))
        .on_prepaint(move |_, _, cx| {
            if let Some(requests) = view.requests {
                requests.finish(cx);
            }
        })
        .into_any_element()
}

fn load_more(board: &Projects, cx: &Context<Projects>) -> impl IntoElement {
    let pending = board.evidence.pending.is_some();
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

struct Rows<'a, 'cx> {
    board: &'a Projects,
    tokens: &'a Tokens,
    cx: &'a Context<'cx, Projects>,
    requests: Option<VisibleRequests>,
}

impl Rows<'_, '_> {
    fn group(&self, group: &ProjectEvidenceGroup, issues: Vec<&ProjectEvidenceIssue>) -> Div {
        let id = format!("project-evidence-group:{}", group.key);
        let label = group_label(group, self.board.evidence.filters.group_by);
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
                            .text_color(self.tokens.muted)
                            .child(format!(
                                "{} of {}",
                                group.issues_with_evidence,
                                issue_count(group.issues_total),
                            )),
                    ),
            )
            .children(issues.into_iter().map(|issue| self.row(issue)))
    }

    fn row(&self, issue: &ProjectEvidenceIssue) -> impl IntoElement {
        let row = v_flex()
            .relative()
            .id(format!("project-evidence-row:{}", issue.identifier));
        let evidence = &self.board.evidence;
        let row = match evidence.committed_row_anchor() {
            Some(anchor) => anchor.attach(&issue.id, row, &evidence.scroll),
            None => row,
        };
        row.test_support()
            .min_w_0()
            .gap_2()
            .py_3()
            .border_t_1()
            .border_color(self.tokens.line)
            .child(issue_heading(
                "project-evidence-issue",
                (&issue.identifier, &issue.title, &issue.state),
                self.tokens,
                self.cx,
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
                        .map(|media| {
                            thumbnails::render(
                                (self.board, self.requests.as_ref()),
                                media,
                                &issue.identifier,
                                self.tokens,
                                self.cx,
                            )
                        }),
                ),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(self.tokens.muted)
                    .child(byline(issue)),
            )
    }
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
