//! One reading surface, shared by a ship and its fleet channel.
use super::requests::open_request;
use super::sources::source_strip;
use super::{Conversation, Route, detail};
use crate::hub::briefings::{Coverage, order};
use gpui_kit::component::{Sizable as _, Size, h_flex, v_flex};
use gpui_kit::{Context, Div, FontWeight, ParentElement as _, Styled as _, div};
use subspace_api_client::channel_status::{Action, ChannelStatus};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::{Tokens, Tone};
use subspace_framework::lucide::IconName;

pub(super) fn current(
    conversation: &Conversation,
    key: &Route,
    status: &ChannelStatus,
    cx: &Context<Conversation>,
) -> Div {
    let mut actions: Vec<_> = status.actions.iter().collect();
    actions.sort_by(|a, b| order(a, b));
    let mut page = v_flex().gap_4().w_full();
    if let Some(item) = &status.current {
        page = page.child(detail::officer(item, key, cx));
    }
    page = page.child(summary_text(conversation, key, status, cx));
    if !actions.is_empty() {
        page = page.child(requests(conversation, key, &actions, cx));
    }
    if let Some(item) = &status.current
        && !item.next_step.is_empty()
    {
        page = page.child(conversation.row_context(cx).literal(
            format!("brief-{}-next", item.revision),
            &item.next_step,
            Tone::Fg,
            cx,
        ));
    }
    page.child(controls(conversation, status, cx))
        .child(source_strip(
            conversation,
            key,
            status,
            actions.first().copied(),
            cx,
        ))
}

fn summary_text(
    conversation: &Conversation,
    key: &Route,
    status: &ChannelStatus,
    cx: &Context<Conversation>,
) -> Div {
    let t = Tokens::current(cx);
    let coverage = conversation
        .hub
        .read(cx)
        .channel_coverage(&conversation.buffer, key, status);
    let mut text = attention_header(coverage, status.actions.len(), &t);
    if let Some(item) = &status.current {
        text = text.child(headline(&item.headline, &t));
        if !item.body.is_empty() {
            text = text.child(conversation.row_context(cx).literal(
                format!("brief-{}-body", item.revision),
                &item.body,
                Tone::Fg,
                cx,
            ));
        }
    } else if coverage != Coverage::Empty {
        text = text.child("No status yet");
    }
    text
}

fn attention_header(coverage: Coverage, count: usize, t: &Tokens) -> Div {
    let mut text = v_flex().gap_2();
    if let Some(label) = detail::attention(coverage, count) {
        let colour = coverage_colour(coverage, t);
        text = text.child(
            div()
                .text_color(colour)
                .font_weight(FontWeight::MEDIUM)
                .child(label),
        );
    }
    text
}

fn controls(
    conversation: &Conversation,
    status: &ChannelStatus,
    cx: &Context<Conversation>,
) -> Div {
    let mut row = h_flex().gap_3().flex_wrap();
    if let Some(nick) = crate::compose::ask::agent(&conversation.roster, &conversation.buffer) {
        let revision = status.current.as_ref().map(|b| b.revision);
        let name = status.current.as_ref().map_or(nick, |item| &item.author);
        row = row.child(
            action_button(
                "brief-ask",
                Intent::Neutral,
                Some(IconName::Reply),
                format!("Ask {name}"),
            )
            .with_size(Size::Medium)
            .on_click(cx.listener(move |this, _, window, cx| this.ask(revision, window, cx))),
        );
    }
    row
}

fn requests(
    conversation: &Conversation,
    key: &Route,
    items: &[&Action],
    cx: &Context<Conversation>,
) -> Div {
    let t = Tokens::current(cx);
    let mut list = v_flex().gap_3().w_full().child(
        div()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(t.fg_strong)
            .child(format!("Waiting on you · {}", items.len())),
    );
    for item in items {
        let subject = match item.kind.as_str() {
            "merge" => format!("Merge · {}", item.reference),
            "review" => format!("Review · {}", item.reference),
            _ if item.reference == "channel" => "In channel".to_owned(),
            _ => item.reference.clone(),
        };
        let reference = if item.urgent {
            format!("Urgent · {subject}")
        } else {
            subject
        };
        let request = v_flex()
            .flex_1()
            .min_w_0()
            .child(
                div()
                    .text_color(t.accent)
                    .font_weight(FontWeight::MEDIUM)
                    .child(reference),
            )
            .child(div().child(item.title.clone()));
        list = list.child(
            h_flex()
                .gap_3()
                .w_full()
                .flex_wrap()
                .child(request)
                .child(open_request(conversation, key, item, cx)),
        );
    }
    list
}

const HEADLINE_SIZE: f32 = 24.;
const HEADLINE_LINE_HEIGHT: f32 = 30.;

fn headline(value: &str, t: &Tokens) -> Div {
    div()
        .text_size(t.heading_size(HEADLINE_SIZE))
        .line_height(t.heading_size(HEADLINE_LINE_HEIGHT))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(t.fg_strong)
        .child(value.to_owned())
}

fn coverage_colour(coverage: Coverage, t: &Tokens) -> gpui_kit::Hsla {
    if coverage == Coverage::Current {
        t.green
    } else {
        t.muted
    }
}
