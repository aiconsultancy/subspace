//! Why a fleet channel's Ship or Starbase tab has no live figures, in one
//! plain sentence: the fleet client's own words for each `FleetState`
//! where it has them, and where the person can act in Settings, where.

use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, App, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    Role, SharedString, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use subspace_client_fleet::FleetState;
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::avatar::FleetUniverse;

/// Where the person saves a fleet's token: the Settings page named in
/// `universe`'s words.
pub(crate) fn settings(universe: FleetUniverse) -> String {
    format!("Open Settings › {} to do it.", universe.fleet().many)
}

/// While the fleet's data is on its way.
pub(crate) fn waiting(universe: FleetUniverse) -> String {
    let fleet = universe.fleet().one_lower;
    format!("Live figures show once the {fleet}'s Fleet API answers.")
}

/// A live fleet whose Fleet API has no ship for the channel's captain.
pub(crate) const NOT_LISTED: &str = "Not listed";
/// A live fleet whose Fleet API sends only an overview it kept after a
/// failed read.
pub(crate) const KEPT: &str = "Not current";
/// A live fleet whose first overview has not arrived.
pub(crate) const FIRST: &str = "Waiting";

/// Why a live fleet shows no ship of its own: its data is kept, not
/// current; its first overview has not arrived; or else its Fleet API does
/// not list the ship. Never "Not listed" before a current overview says so.
pub(crate) fn unshown(
    fleet: Option<&crate::live::FleetLive>,
    universe: FleetUniverse,
) -> (&'static str, String) {
    let (one, ship) = (universe.fleet().one_lower, universe.ship().one_lower);
    match fleet {
        Some(fleet) if fleet.kept() => (
            KEPT,
            format!(
                "The {one}'s Fleet API could not read the {one} just now and sent what it last read. Live figures show once it reads the {one}."
            ),
        ),
        Some(fleet) if fleet.listed() => (
            NOT_LISTED,
            format!("The {one}'s Fleet API does not list this {ship}."),
        ),
        _ => (FIRST, waiting(universe)),
    }
}

/// The tab's title and sentence for a fleet in `state`; `None` while its
/// data arrives.
pub(crate) fn reason(
    state: &FleetState,
    universe: FleetUniverse,
) -> Option<(&'static str, String)> {
    if state.is_live() {
        return None;
    }
    let sentence = match (state, state.help()) {
        (FleetState::NoToken | FleetState::AddressChanged { .. }, Some(help)) => {
            format!("{help} {}", settings(universe))
        }
        (FleetState::Checking, _) => {
            format!("Reading the {}'s saved token.", universe.fleet().one_lower)
        }
        (_, Some(help)) => help.to_owned(),
        (_, None) => waiting(universe),
    };
    Some((state.label(), sentence))
}

/// The reason: its title in strong text, then the sentence, wrapping.
pub(super) fn view(title: impl Into<SharedString>, sentence: String, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    let title = title.into();
    v_flex()
        .id("irc-inspector-reason")
        .role(Role::Note)
        .aria_label(format!("{title}: {sentence}"))
        .test_support()
        .w_full()
        .min_w_0()
        .gap_1()
        .text_size(tokens.secondary_size())
        .child(
            div()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong)
                .child(title),
        )
        .child(div().text_color(tokens.muted).child(sentence))
        .into_any_element()
}
