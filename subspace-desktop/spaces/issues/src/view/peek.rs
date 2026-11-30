//! The inspector beside the list: the selected issue's title, summary and
//! properties, supplemented by the detail read for that row.

use chrono::Utc;
use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, App, Context, Div, FontWeight, InteractiveElement as _, IntoElement,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _,
    TestSupportExt as _, div,
};
use subspace_api_client::model::IssueFields;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::dates::relative_time;
use subspace_framework::dashboard::rich::plain_text_with;
use subspace_framework::dashboard::row_menu::MenuChat;
use subspace_framework::dashboard::workspace::{self, Inspector};
use subspace_framework::dashboard::{Tokens, feedback, heading_font};
use subspace_framework::lucide::IconName;

use super::issue::{properties, record, relations};
use crate::Issues;
use crate::docks::Dock;

/// The inspector's title before an issue is selected.
const NO_SELECTION_TITLE: &str = "Issue";
const NO_SELECTION: &str = "Select an issue to see it here.";

pub(super) fn inspector(issues: &Issues, cx: &mut Context<Issues>) -> Inspector {
    let close = cx.listener(|this, _, _, cx| this.toggle_dock(Dock::Inspector, cx));
    let selected = issues
        .list
        .selected()
        .and_then(|key| issues.issue(key).map(|item| (key.clone(), item)));
    let Some((key, item)) = selected else {
        let tokens = Tokens::current(cx);
        return Inspector::new("issues-peek", NO_SELECTION_TITLE)
            .on_close("Close inspector", close)
            .child(
                div()
                    .id("issues-peek-empty")
                    .test_support()
                    .child(feedback::empty_line(
                        &tokens,
                        "issues-peek-empty-text",
                        NO_SELECTION,
                    )),
            );
    };
    let open = action_button(
        "issues-peek-open",
        Intent::Neutral,
        Some(IconName::ArrowUpRight),
        "Open",
    )
    .on_click(cx.listener(move |this, _, _, cx| this.open_row(&key, cx)));
    Inspector::new("issues-peek", item.fields.identifier.clone())
        .action(open)
        .on_close("Close inspector", close)
        .children(body(issues, &item.fields, cx))
}

fn body(issues: &Issues, fields: &IssueFields, cx: &mut Context<Issues>) -> Vec<AnyElement> {
    let tokens = Tokens::current(cx);
    let preview = issues.peek.as_ref().and_then(|read| read.result.as_ref());
    let loading = issues.peek.as_ref().is_some_and(|read| read.loading);
    let mut parts = vec![
        lead(fields, &tokens, cx).into_any_element(),
        workspace::section("Properties", cx)
            .child(properties::preview(
                fields,
                &issues.projects,
                issues.peek.as_ref(),
                &tokens,
                cx,
            ))
            .into_any_element(),
    ];
    if let Some(preview) = preview {
        parts.push(relations::render(&preview.detail, None, &tokens, cx));
        parts.push(record::render(&preview.detail, &tokens, cx));
    } else if issues.peek.is_some() {
        let message = if loading {
            "Loading relations and record…"
        } else {
            "Couldn’t load relations and record."
        };
        parts.push(
            div()
                .text_color(tokens.muted)
                .text_size(tokens.secondary_size())
                .child(message)
                .into_any_element(),
        );
    }
    parts.extend(fields.last_activity.as_ref().map(|activity| {
        let age = relative_time(&fields.last_activity_at, Utc::now());
        let words = crate::activity_words::summary(Some(activity), &age);
        workspace::section("Latest activity", cx)
            .child(text("issues-peek-activity", &words, &tokens))
            .test_support()
            .into_any_element()
    }));
    parts
}

fn lead(fields: &IssueFields, tokens: &Tokens, cx: &App) -> Div {
    let title = div()
        .id("issues-peek-title")
        .aria_label(fields.title.clone())
        .test_support()
        .font_family(heading_font(cx))
        .text_size(tokens.heading_font)
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(tokens.fg_strong)
        .child(plain_text_with(
            "issues-peek-title-text",
            &fields.title,
            MenuChat::Off,
        ));
    v_flex().w_full().min_w_0().gap_2().child(title).children(
        fields
            .summary
            .as_deref()
            .map(str::trim)
            .filter(|summary| !summary.is_empty())
            .map(|summary| {
                text("issues-peek-summary-text", summary, tokens)
                    .id("issues-peek-summary")
                    .aria_label(summary.to_owned())
                    .test_support()
            }),
    )
}

/// Issue text: selectable, and never offered to chat.
fn text(id: &'static str, value: &str, tokens: &Tokens) -> Div {
    div()
        .min_w_0()
        .text_size(tokens.secondary_size())
        .text_color(tokens.fg)
        .child(plain_text_with(
            SharedString::from(id),
            value,
            MenuChat::Off,
        ))
}
