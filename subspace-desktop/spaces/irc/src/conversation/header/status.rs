//! A status already identifies the author and their current activity.
//! Keep the toolbar to the channel name and its fleet context.
use super::{Conversation, HeaderFacts};
use gpui_kit::component::h_flex;
use gpui_kit::{
    AnyElement, App, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    Role, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use subspace_framework::dashboard::{Tokens, avatar::FleetUniverse, truncated};

pub(super) fn briefing_title(
    conversation: &Conversation,
    facts: &HeaderFacts,
    cx: &App,
) -> Option<AnyElement> {
    let universe = FleetUniverse::current(cx);
    let hub = conversation.hub.read(cx);
    let (route, _) = hub.briefing(&conversation.buffer, cx)?;
    let fleet = hub
        .initiatives
        .catalog
        .read(cx)
        .selected()?
        .assigned_fleets()
        .find(|f| f.id == route.fleet)?;
    let (title, context) = if route.ship.is_some() {
        (
            crate::fleet::short_name(Some(&fleet.slug), &facts.title).to_owned(),
            facts.network.clone(),
        )
    } else {
        let count = fleet.ships.len();
        (
            universe.starbase().to_lowercase(),
            format!("{count} {}", universe.ship().counted(count)),
        )
    };
    let tokens = Tokens::current(cx);
    Some(
        h_flex()
            .id("irc-header")
            .role(Role::Heading)
            .aria_label(facts.spoken(universe))
            .test_support()
            .w_full()
            .min_w_0()
            .gap_3()
            .text_size(tokens.row_font)
            .text_color(tokens.fg_strong)
            .child(
                truncated::text("irc-status-title", format!("#  {title}"))
                    .font_weight(FontWeight::SEMIBOLD)
                    .flex_1(),
            )
            .child(
                div()
                    .text_size(tokens.secondary_size())
                    .text_color(tokens.muted)
                    .child(context),
            )
            .into_any_element(),
    )
}
