//! The Space in the shared workspace layout: the navigator lists the views,
//! projects and initiatives; the pane's tab strip names the open view and
//! its toolbar holds search, filters and actions over the grouped list (or
//! a state in its place); the inspector peeks at the selected issue. The
//! connection, account, count and read time are the status bar's.

mod inbox;
pub(crate) mod issue;
mod peek;
mod render;
mod shell;
pub(crate) use inbox::palette_commands as inbox_palette;
pub(crate) use issue::section_heading;
pub(crate) use render::shows_list_search;
pub(crate) mod lanes;
pub(crate) mod progress;
mod states;

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _, Role,
    SharedString, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, Window, div,
};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::{Row, Tokens, feedback, list};

use crate::Issues;
use crate::lines;
use crate::model::{IssuePriority, SubIssues, Tab};
use subspace_issues_core::scope::Body;

/// The list's shared status for its toolbar: Offline over kept content, or
/// Ready.
pub(crate) fn list_status(
    listing: &subspace_issues_core::listing::Listing,
    now: std::time::Instant,
) -> list::LoadStatus {
    let (Some(content), Some(_)) = (listing.content(), listing.offline()) else {
        return list::LoadStatus::Ready;
    };
    let (title, message) = subspace_issues_core::scope::offline_text(content.read_at(), now);
    list::LoadStatus::Failed {
        title: title.into(),
        message: message.into(),
    }
}

/// How many sub-issues the list hides, while it hides some: the Sub-issues
/// switch and the status bar say so.
pub(crate) fn hidden_subissues(issues: &Issues) -> Option<u32> {
    let hiding = issues.sub_issues == SubIssues::Hidden && issues.listing.content().is_some();
    issues
        .listing
        .hidden_subissues_count()
        .filter(|count| hiding && *count > 0)
}

fn body_element(
    issues: &Issues,
    body: &Body,
    tokens: &Tokens,
    window: &mut Window,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let frame = div().flex_1().min_h_0().w_full();
    match body {
        Body::List => v_flex()
            .flex_1()
            .min_h_0()
            .w_full()
            .children(hidden_match_notice(issues, tokens, cx))
            .child(frame.child(list::render(issues, window, cx)))
            .into_any_element(),
        Body::Loading { .. } => frame
            .child(
                div()
                    .id("issues-loading")
                    .role(Role::Status)
                    .aria_label("Loading issues")
                    .test_support()
                    .child(feedback::skeleton(tokens)),
            )
            .into_any_element(),
        Body::Screen { screen, .. } => frame
            .child(states::render(screen, tokens, cx))
            .into_any_element(),
    }
}

fn hidden_match_notice(
    issues: &Issues,
    tokens: &Tokens,
    cx: &Context<Issues>,
) -> Option<impl IntoElement> {
    let count = issues.hidden_subissue_recovery()?;
    // Empty lists use the list recovery, and search can also have visible matches.
    if issues.listing.issue_count() == Some(0) {
        return None;
    }
    Some(
        h_flex()
            .flex_wrap()
            .gap_2()
            .px(subspace_framework::dashboard::workspace::text_edge(tokens))
            .py_1()
            .border_b_1()
            .border_color(tokens.hair)
            .text_color(tokens.muted)
            .child(
                div()
                    .id("issues-search-subissue-status")
                    .role(Role::Status)
                    .child(hidden_match_text(count)),
            )
            .child(show_matching_subissues(issues, cx)),
    )
}

pub(crate) fn hidden_match_text(count: u32) -> String {
    if count == 1 {
        "1 matching sub-issue is hidden".to_owned()
    } else {
        format!("{count} matching sub-issues are hidden")
    }
}

pub(crate) fn show_matching_subissues(issues: &Issues, cx: &Context<Issues>) -> impl IntoElement {
    let label = if issues.subissue_recovery_clears_trackers() {
        "Show sub-issues and clear Trackers filter"
    } else {
        "Show sub-issues"
    };
    action_button(
        "issues-show-matching-subissues",
        Intent::Neutral,
        None,
        label,
    )
    .on_click(cx.listener(|this, _, window, cx| {
        this.focus.focus(window, cx);
        this.reveal_matching_subissues(cx);
    }))
}

/// Subspace API's empty wording for the current filters, search or tab.
pub(crate) fn empty_message(tab: Tab, query: &str, filtered: bool) -> (SharedString, SharedString) {
    if !query.is_empty() {
        return (
            "No issues match your search".into(),
            "Try other words, or clear the search.".into(),
        );
    }
    if filtered {
        return (
            "No issues match your filters".into(),
            "Try changing your filters.".into(),
        );
    }
    let empty = if tab == Tab::MyIssues && subspace_api_client::capabilities().issue_owners {
        "No issues you own or are assigned to"
    } else {
        tab.spec().empty
    };
    (empty.into(), "Try another project, or reload.".into())
}

/// A row's accessible name: identifier, state, priority and title, so the
/// icon-only lanes are never the only way to read them.
pub(crate) fn row_label(issues: &Issues, row: &Row) -> SharedString {
    let Some(item) = issues.issue(&row.key) else {
        return row.title.clone();
    };
    let fields = &item.fields;
    let mut label = format!(
        "{}, {}, {}, {}",
        fields.identifier,
        fields.state.name,
        IssuePriority::from_value(fields.priority).label(),
        fields.title
    );
    let parent = fields.parent_id.as_deref().filter(|_| row.indent > 0);
    if let Some(parent) = parent.and_then(|id| issues.issue(&lines::issue_key(id))) {
        label.push_str(", sub-issue of ");
        label.push_str(&parent.fields.identifier);
    }
    label.into()
}
