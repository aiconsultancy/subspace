//! Jump between a ship, its fleet channel and previous revisions.
use super::{Conversation, ConversationEvent, Route};
use crate::markup::Ref;
use gpui_kit::component::h_flex;
use gpui_kit::{App, Context, Div, ParentElement as _, Styled as _, div};
use subspace_api_client::channel_status::{Action, ChannelStatus};
use subspace_client_irc::Target;
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::lucide::IconName;

pub(super) fn source_strip(
    conversation: &Conversation,
    key: &Route,
    status: &ChannelStatus,
    primary: Option<&Action>,
    cx: &Context<Conversation>,
) -> Div {
    let t = Tokens::current(cx);
    let mut row = h_flex()
        .flex_wrap()
        .mt_4()
        .gap_2()
        .pt_3()
        .border_t_1()
        .border_color(t.line)
        .text_color(t.muted)
        .text_size(t.secondary_size());
    if let Some(item) = &status.current {
        let origin = if item.generated { " · Generated" } else { "" };
        row = row.child(
            action_button(
                "brief-source",
                Intent::Quiet,
                Some(IconName::Clock),
                format!("Revision {}{origin}", item.revision),
            )
            .on_click(cx.listener(|this, _, _, cx| this.history(None, cx))),
        );
    }
    if let Some((name, label)) = counterpart(conversation, key, primary, cx) {
        row = row.child(div().flex_1()).child(
            action_button(
                "brief-counterpart",
                Intent::Quiet,
                Some(IconName::ArrowRight),
                label,
            )
            .on_click(cx.listener(move |_, _, _, cx| {
                cx.emit(ConversationEvent::Open(Ref::Channel(name.clone())))
            })),
        );
    }
    row
}

fn counterpart(
    conversation: &Conversation,
    route: &Route,
    primary: Option<&Action>,
    cx: &App,
) -> Option<(String, String)> {
    let hub = conversation.hub.read(cx);
    hub.state.buffers().find_map(|(buffer, _)| {
        if buffer.network != conversation.buffer.network {
            return None;
        }
        let (other, item) = hub.briefing(buffer, cx)?;
        let Target::Channel(name) = &buffer.target else {
            return None;
        };
        if route.fleet != other.fleet || route.ship.is_some() == other.ship.is_some() {
            return None;
        }
        let label = if other.ship.is_none() {
            format!("View {}", FleetUniverse::current(cx).starbase())
        } else if item.actions.contains(primary?) {
            name.clone()
        } else {
            return None;
        };
        Some((name.clone(), label))
    })
}
