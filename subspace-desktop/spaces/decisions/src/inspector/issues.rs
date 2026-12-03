//! Linked issue rows in the decision inspector.

use gpui_kit::component::{Icon, Sizable as _, h_flex};
use gpui_kit::{
    AnyElement, ClickEvent, Context, InteractiveElement as _, IntoElement, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use subspace_framework::dashboard::{Tokens, action::row_button, feedback, truncated, workspace};
use subspace_framework::lucide::IconName;

use crate::{Decisions, open_issue, peek::Issue};

/// The linked issues, each opening in the Space that answers for issues.
pub(super) fn section(
    issues: &[Issue],
    more: usize,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> AnyElement {
    let rows: Vec<AnyElement> = issues.iter().map(|issue| issue_row(issue, cx)).collect();
    let more = (more > 0).then(|| {
        feedback::empty_line(
            tokens,
            "decisions-more-issues",
            format!("and {more} more linked issues"),
        )
    });
    workspace::section("Linked issues", cx)
        .children(rows)
        .children(more)
        .into_any_element()
}

fn issue_row(issue: &Issue, cx: &mut Context<Decisions>) -> AnyElement {
    let identifier = issue.identifier.clone();
    let label = format!("{} {}", issue.identifier, issue.title);
    let content = h_flex()
        .id(SharedString::from(format!(
            "decisions-issue-content:{}",
            issue.identifier
        )))
        .test_support()
        .min_w_0()
        .gap_2()
        .child(Icon::from(IconName::CircleDot).xsmall().flex_shrink_0())
        .child(truncated::text(
            SharedString::from(format!("decisions-issue-title:{}", issue.identifier)),
            label.clone(),
        ));
    let button = row_button(
        SharedString::from(format!("decisions-issue:{}", issue.identifier)),
        format!("Open issue {}: {}", issue.identifier, issue.title),
        content,
    )
    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
        open_issue::open(&identifier, this, cx);
    }));
    div()
        .id(SharedString::from(format!(
            "decisions-issue-row:{}",
            issue.identifier
        )))
        .test_support()
        .aria_label(format!("{} {}", issue.identifier, issue.title))
        .min_w_0()
        .child(button)
        .into_any_element()
}
