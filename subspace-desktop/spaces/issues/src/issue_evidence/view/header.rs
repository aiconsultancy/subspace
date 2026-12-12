use gpui_kit::base::TestTextExt as _;
use gpui_kit::component::{ActiveTheme as _, h_flex, tooltip::Tooltip, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, Context, Div, FontWeight, InteractiveElement as _, IntoElement, ParentElement as _, Role,
    SharedString, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use subspace_api_client::{issue_evidence::IssueEvidence, model::PullRequest};
use subspace_framework::{
    dashboard::{
        Tokens,
        action::{Intent, action_button},
        links,
    },
    lucide::IconName,
};

use super::Entry;
use crate::{Issues, view::issue::format_date};

const SHORT_COMMIT_LENGTH: usize = 7;

pub(super) fn header(issues: &Issues, entry: &Entry, tokens: &Tokens, cx: &Context<Issues>) -> Div {
    let data = &entry.data;
    v_flex()
        .min_w_0()
        .gap_1()
        .child(
            div()
                .id(format!("issue-evidence-title:{}", data.id))
                .test_support()
                .min_w_0()
                .text_size(tokens.row_font)
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong)
                .child(data.title.clone()),
        )
        .child(
            h_flex()
                .min_w_0()
                .items_start()
                .gap_3()
                .child(byline(issues, data, tokens, cx))
                .when(
                    issues.can_open_issue_evidence_dialog()
                        && issues.can_edit_issue_evidence(entry),
                    |row| row.child(entry_actions(entry, cx)),
                ),
        )
}

fn byline(issues: &Issues, data: &IssueEvidence, tokens: &Tokens, cx: &App) -> impl IntoElement {
    let mut name = data.created_by.attribution();
    if let Some(crew) = &data.relayed_crew {
        name.push_str(&format!(" for {} ({})", crew.name, crew.model));
    }
    h_flex()
        .id(format!("issue-evidence-byline:{}", data.id))
        .test_support()
        .flex_1()
        .min_w_0()
        .flex_wrap()
        .items_baseline()
        .gap_1()
        .text_size(tokens.secondary_size())
        .text_color(tokens.muted)
        .child(
            div()
                .min_w_0()
                .max_w_full()
                .child(format!("{name} · {}", format_date(&data.created_at))),
        )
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
    Some(
        h_flex()
            .min_w_0()
            .max_w_full()
            .gap_1()
            .child("·")
            .child(links::external_marked(
                format!("issue-evidence-pr:{id}"),
                label,
                url.to_owned(),
                tokens,
            )),
    )
}

fn entry_actions(entry: &Entry, cx: &Context<Issues>) -> Div {
    let edit = entry.data.id.clone();
    let remove = edit.clone();
    h_flex()
        .flex_shrink_0()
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
