//! One reading surface, shared by a ship and its fleet channel.
use super::sources::source_strip;
use super::{Conversation, ConversationEvent, Route, detail};
use crate::hub::briefings::{Coverage, order};
use gpui_kit::component::{Disableable as _, Sizable as _, Size, h_flex, v_flex};
use gpui_kit::{App, Context, Div, FontWeight, ParentElement as _, Styled as _, div};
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
    let primary = actions.first().copied();
    let mut page = v_flex().gap_6().w_full();
    if let Some(item) = &status.current {
        page = page.child(detail::officer(item, key, cx));
    }
    page = page
        .child(summary_text(conversation, key, status, primary, cx))
        .child(controls(conversation, key, status, primary, cx));
    if actions.len() > 1 {
        page = page.child(other_requests(conversation, key, &actions, cx));
    }
    page.child(source_strip(conversation, key, status, primary, cx))
}

fn summary_text(
    conversation: &Conversation,
    key: &Route,
    status: &ChannelStatus,
    primary: Option<&Action>,
    cx: &Context<Conversation>,
) -> Div {
    let t = Tokens::current(cx);
    let coverage = conversation
        .hub
        .read(cx)
        .channel_coverage(&conversation.buffer, key, status);
    let mut text = v_flex().gap_2();
    if let Some(label) = detail::attention(coverage, status.actions.len()) {
        let colour = coverage_colour(coverage, &t);
        text = text.child(
            div()
                .text_color(colour)
                .font_weight(FontWeight::MEDIUM)
                .child(label),
        );
    }
    if let Some(action) = primary {
        text = text.child(request_title(action, true, cx));
    }
    if let Some(item) = &status.current {
        if primary.is_none() {
            text = text.child(headline(&item.headline, &t));
        }
        let context = conversation.row_context(cx);
        for (ix, value) in [&item.headline, &item.body, &item.next_step]
            .into_iter()
            .enumerate()
        {
            if value.is_empty() || (ix == 0 && primary.is_none()) {
                continue;
            }
            text = text.child(context.literal(
                format!("brief-{}-{ix}", item.revision),
                value,
                Tone::Fg,
                cx,
            ));
        }
    } else if coverage != Coverage::Empty {
        text = text.child("No status yet");
    }
    text
}

fn controls(
    conversation: &Conversation,
    key: &Route,
    status: &ChannelStatus,
    primary: Option<&Action>,
    cx: &Context<Conversation>,
) -> Div {
    let mut row = h_flex().gap_3().flex_wrap();
    if let Some(item) = primary {
        row = row.child(open_request(conversation, key, item, Intent::Primary, cx));
    }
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

fn other_requests(
    conversation: &Conversation,
    key: &Route,
    items: &[&Action],
    cx: &Context<Conversation>,
) -> Div {
    let label = if conversation.brief.expanded {
        "Show fewer".to_owned()
    } else {
        format!("View all ({})", items.len())
    };
    let mut list = v_flex().gap_4().child(h_flex().child(
        action_button("brief-all", Intent::Quiet, Some(IconName::Inbox), label).on_click(
            cx.listener(|this, _, _, cx| {
                this.brief.expanded = !this.brief.expanded;
                cx.notify();
            }),
        ),
    ));
    if conversation.brief.expanded {
        for item in items.iter().skip(1) {
            list = list.child(
                v_flex()
                    .gap_2()
                    .child(request_title(item, false, cx))
                    .child(open_request(conversation, key, item, Intent::Neutral, cx)),
            );
        }
    }
    list
}

fn open_request(
    conversation: &Conversation,
    key: &Route,
    item: &Action,
    intent: Intent,
    cx: &Context<Conversation>,
) -> Div {
    let (fleet, item) = (key.fleet.clone(), item.clone());
    let target = detail::reference(&item);
    let id = format!("brief-open-{}", item.id);
    let label = if item.kind == "decision" {
        "View decision"
    } else {
        "View issue"
    };
    let available = target.is_some()
        && (item.kind != "decision"
            || crate::decision_references::available(conversation.hub.read(cx), cx));
    h_flex().child(
        action_button(id, intent, Some(IconName::ArrowRight), label)
            .with_size(Size::Medium)
            .font_weight(FontWeight::SEMIBOLD)
            .disabled(!available)
            .on_click(cx.listener(move |this, _, _, cx| {
                if let Some(found) = target.clone()
                    && this
                        .hub
                        .read(cx)
                        .briefing(&this.buffer, cx)
                        .is_some_and(|(key, status)| {
                            key.fleet == fleet && status.actions.contains(&item)
                        })
                {
                    this.hub.update(cx, |hub, cx| {
                        hub.briefings.read(&fleet, &item);
                        cx.notify();
                    });
                    cx.emit(ConversationEvent::Open(found));
                }
            })),
    )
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

fn request_title(item: &Action, primary: bool, cx: &App) -> Div {
    let t = Tokens::current(cx);
    let tag = match (item.urgent, item.kind.as_str()) {
        (true, _) => "Urgent",
        (_, "decision") => "Your decision",
        _ => "Needs you",
    };
    let title = if primary {
        headline(&item.title, &t)
    } else {
        div()
            .font_weight(FontWeight::SEMIBOLD)
            .child(item.title.clone())
    };
    v_flex()
        .gap_2()
        .child(
            div()
                .text_color(t.accent)
                .font_weight(FontWeight::SEMIBOLD)
                .child(format!("{tag} · {}", item.reference)),
        )
        .child(title)
}

fn coverage_colour(coverage: Coverage, t: &Tokens) -> gpui_kit::Hsla {
    if coverage == Coverage::Current {
        t.green
    } else {
        t.muted
    }
}
