//! Crew rows in the Ship tab.

use gpui_kit::component::h_flex;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, Styled as _, TestSupportExt as _, div,
};
use subspace_framework::dashboard::avatar::{AgentIcons, AgentRank, FleetUniverse};
use subspace_framework::dashboard::{Tokens, action::row_button, avatar, reveal_focus, truncated};

use crate::{
    Irc,
    live::{CrewLine, ShipLive},
};

use super::super::ship::work;

pub(in super::super) fn visible_members(ship: &ShipLive, show_all: bool) -> &[CrewLine] {
    let count = if show_all {
        ship.members.len()
    } else {
        ship.members.len().min(crate::live::ship::MAX_CREW)
    };
    &ship.members[..count]
}

/// One crew member: their dot, name, work and how long.
pub(in super::super) fn row(
    board: &Irc,
    member: &CrewLine,
    route: (&ShipLive, Option<&str>),
    since: String,
    cx: &mut Context<Irc>,
) -> AnyElement {
    let (ship, fleet) = route;
    let tokens = Tokens::current(cx);
    let id = SharedString::from(format!("irc-inspector-crew:{}", member.id));
    let universe = FleetUniverse::current(cx);
    let runner = (universe != FleetUniverse::Space)
        .then(|| {
            avatar::agent(format!("{id}:runner"), AgentRank::Crew, member.name.clone()).small()
        })
        .and_then(|face| avatar::agent_icon(face, AgentIcons::current(cx)));
    let row = h_flex()
        .w_full()
        .min_w_0()
        .gap_2()
        .items_center()
        .text_size(tokens.secondary_size())
        .child(avatar::activity_dot(member.working, &tokens))
        .children(runner)
        .child(
            div()
                .flex_shrink_0()
                .text_color(if member.working {
                    tokens.fg_strong
                } else {
                    tokens.muted
                })
                .child(member.name.clone()),
        )
        .child(
            truncated::text(
                format!("irc-inspector-crew-work:{}", member.id),
                work(member),
            )
            .flex_1()
            .text_color(tokens.muted),
        )
        .child(
            div()
                .flex_shrink_0()
                .text_size(tokens.caption_size())
                .text_color(tokens.muted)
                .child(since),
        );
    let Some(fleet) = fleet else {
        return row.id(id).test_support().into_any_element();
    };
    let target = (fleet.to_owned(), ship.id.clone(), member.id.clone());
    let focus = &board.inspector_crew_focus;
    let role = universe.word("crew member", "runner", "engineer");
    let button = row_button(id.clone(), format!("Open {role} {}", member.name), row)
        .min_w_0()
        .when(focus.returned.as_deref() == Some(&member.id), |button| {
            button.track_focus(&focus.row)
        })
        .on_click(cx.listener(move |board, _, window, cx| {
            super::open(board, &target, window, cx);
        }));
    reveal_focus::scope(id, &board.ship_panel.scroll, button).into_any_element()
}
