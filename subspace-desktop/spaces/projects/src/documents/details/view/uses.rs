//! The rows of Used in: the projects that link the document, then the issues.

use gpui_kit::component::{Disableable as _, Icon, Sizable as _, h_flex};
use gpui_kit::{
    AnyElement, Context, FontWeight, IntoElement, ParentElement as _, Styled as _, div,
};
use subspace_api_client::{documents::DocumentUse, model::StateSummary};
use subspace_framework::contracts::issues::StateType;
use subspace_framework::dashboard::{
    Tokens, action::row_button, feedback, icon_button::IconButton, issue_state, truncated,
};
use subspace_framework::lucide::IconName;

use super::show_more;
use crate::{
    Projects,
    documents::details::uses::{IssueUse, Uses},
    view::project_label,
};

pub(super) fn rows(
    this: &Projects,
    id: &str,
    uses: &Uses,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Vec<AnyElement> {
    if uses.is_empty() {
        let none = feedback::empty_line(tokens, "document-uses-none", "Not used anywhere yet.");
        return vec![none.into_any_element()];
    }
    let held = this.editing_held();
    let projects = uses
        .projects
        .iter()
        .map(|project| project_row(this, project, held, cx));
    let issues = uses
        .shown_issues()
        .map(|(issue, state)| issue_row(issue, state, tokens, cx));
    let more = uses.has_more().then(|| {
        let id = id.to_owned();
        show_more("document-uses-more")
            .on_click(cx.listener(move |this, _, _, cx| this.show_more_uses(&id, cx)))
    });
    projects
        .chain(issues)
        .chain(more)
        .map(IntoElement::into_any_element)
        .collect()
}

/// Its key and name if the app knows it, or what the service calls it.
fn project_row(
    this: &Projects,
    project: &DocumentUse,
    held: bool,
    cx: &Context<Projects>,
) -> IconButton {
    let id = project.target.id.clone();
    let name = this
        .known_project(&id)
        .map_or_else(|| project.label.clone(), project_label);
    let archived = if project.archived { " · Archived" } else { "" };
    let label = format!("{name}{archived}");
    let content = h_flex()
        .min_w_0()
        .gap_2()
        .child(Icon::from(IconName::Folder).xsmall().flex_shrink_0())
        .child(truncated::text(format!("document-use-title:{id}"), label));
    row_button(
        format!("document-use:{id}"),
        format!("Open project {name}"),
        content,
    )
    .disabled(held)
    .on_click(cx.listener(move |this, _, _, cx| this.open_project(id.clone(), cx)))
}

fn issue_row(
    issue: &IssueUse,
    state: Option<&StateSummary>,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> IconButton {
    let kind = state.and_then(|state| StateType::parse(&state.kind));
    let (glyph, tone) = issue_state::glyph(kind);
    let key = issue.key.clone();
    let content = h_flex()
        .min_w_0()
        .gap_2()
        .child(
            Icon::from(glyph)
                .xsmall()
                .flex_shrink_0()
                .text_color(tokens.tone(tone)),
        )
        .child(
            div()
                .flex_shrink_0()
                .font_weight(FontWeight::SEMIBOLD)
                .child(key.clone()),
        )
        .child(truncated::text(
            format!("document-use-title:{key}"),
            issue.title.clone(),
        ));
    let state = state.map_or_else(String::new, |state| format!(", {}", state.name));
    row_button(
        format!("document-use:{key}"),
        format!("Open issue {key}: {}{state}", issue.title),
        content,
    )
    .on_click(cx.listener(move |this, _, _, cx| this.open_linked_issue(&key, cx)))
}
