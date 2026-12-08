//! Independent, searchable fleet and initiative choices for Channels.

mod fleet;

use fleet::{fleet_button, fleet_menu, fleet_name, fleet_unit, pick_fleet};

use crate::Irc;
use gpui_kit::{AnyElement, App, Context, Entity, ParentElement as _, Styled as _, Window, div};
use subspace_api_client::initiatives::Catalog;
use subspace_framework::dashboard::anchored::Anchor;
use subspace_framework::dashboard::menu::{Menu, MenuAnchors, MenuContents, MenuEvent};
use subspace_framework::dashboard::overflow_toolbar::{OverflowToolbar, OverflowUnit};
use subspace_framework::dashboard::{PaletteCommand, Tokens, workspace};

const ANCHOR: &str = "irc-initiative";
const FLEET: &str = "irc-fleet";

#[derive(Default)]
pub(crate) struct Picker {
    anchors: MenuAnchors,
    menu: Option<Entity<Menu>>,
    revision: u64,
}

impl Picker {
    pub(crate) fn host(&self) -> Option<Entity<Anchor>> {
        self.anchors.view()
    }

    /// Whether the chooser is open, from its own button or from the overflow
    /// menu's chevron.
    pub(crate) fn is_open(&self) -> bool {
        self.menu.is_some()
    }

    pub(crate) fn dismiss(&mut self, window: &mut Window, cx: &mut App) {
        self.anchors.dismiss(window, cx);
        self.menu = None;
    }
}

/// What the status bar adds about initiatives: that the API cannot be
/// reached, in the words every Space uses for it, the connection the
/// selected initiative still needs, that the memberships are being read or
/// unavailable, or that the person belongs to no initiative yet.
pub(crate) fn hint(board: &Irc, cx: &App) -> Option<String> {
    if !subspace_api_client::capabilities().initiative_channels {
        return None;
    }
    let hub = board.hub.as_ref()?.read(cx);
    if hub.api_unreachable(cx) {
        return Some(subspace_api_client::unreachable_message());
    }
    let catalog = hub.initiatives.catalog.read(cx);
    if let Some(problem) = hub.initiative_sign_in_problem() {
        return Some(problem);
    }
    if catalog.has_memberships()
        && let Some(missing) = hub.missing_initiative_network()
    {
        return Some(missing);
    }
    catalog.hint()
}

/// The picker shows while any initiative (or the default server) has a
/// connection, including while the selected one's server has none, so
/// another initiative can be chosen. It offers initiatives only: a member
/// always has one selected, so Local channels is not a choice.
fn catalog<'a>(board: &'a Irc, cx: &'a App) -> Option<&'a Catalog> {
    // Where the organisation does not serve initiative channels and fleets,
    // Channels uses its configured connections and offers no initiative
    // choice.
    if !subspace_api_client::capabilities().initiative_channels {
        return None;
    }
    let hub = board.hub.as_ref()?.read(cx);
    let catalog = hub.initiatives.catalog.read(cx);
    (catalog.has_memberships() && hub.serves_any_initiative(catalog.memberships()))
        .then_some(catalog)
}

/// The picker's button, while there is an initiative to choose.
fn button(board: &Irc, navigator: bool, cx: &mut Context<Irc>) -> Option<AnyElement> {
    let catalog = catalog(board, cx)?;
    let button = catalog.button("irc-initiative-button");
    let button = if navigator {
        button
    } else {
        let label = catalog.selected().map_or_else(
            || "Initiative".into(),
            |item| format!("Initiative: {}", item.name),
        );
        button.label(label)
    };
    let button = button.on_click(cx.listener(|this, _, window, cx| open(this, ANCHOR, window, cx)));
    Some(board.initiative_menu.anchors.trigger(ANCHOR, button, cx))
}

/// The picker as a unit of the toolbar's leading overflow. Its key is the
/// picker's anchor, so a hidden picker opens from the overflow chevron once
/// [`set_toolbar`] names the toolbar.
fn initiative_unit(board: &Irc, cx: &App) -> Option<OverflowUnit> {
    let (owner, opener) = (board.me.clone(), board.me.clone());
    Some(catalog(board, cx)?.overflow_unit(
        ANCHOR,
        false,
        move |_, cx| {
            owner
                .update(cx, |board, cx| button(board, false, cx))
                .ok()
                .flatten()
        },
        move |window, cx| {
            _ = opener.update(cx, |board, cx| open(board, ANCHOR, window, cx));
        },
    ))
}

/// The toolbar the picker's unit sits in.
pub(crate) fn set_toolbar(board: &Irc, toolbar: &Entity<OverflowToolbar>) {
    board.initiative_menu.anchors.set_toolbar(toolbar);
}

fn command(board: &Irc, key: &'static str, label: &'static str) -> PaletteCommand {
    let board = board.me.clone();
    PaletteCommand::callback(label, move |window, cx| {
        _ = board.update(cx, |board, cx| open(board, key, window, cx));
    })
    .keywords("channels irc team")
}

pub(crate) fn commands(board: &Irc, cx: &App) -> Vec<PaletteCommand> {
    let fleet = fleet_name(board, cx).map(|_| command(board, FLEET, "Switch fleet…"));
    let initiative = catalog(board, cx).map(|_| command(board, ANCHOR, "Switch initiative…"));
    fleet.into_iter().chain(initiative).collect()
}

fn open(board: &mut Irc, key: &'static str, window: &mut Window, cx: &mut Context<Irc>) {
    let Some((revision, menu)) = choices(board, key, cx) else {
        return;
    };
    let anchor = board.initiative_menu.anchors.anchor(key, cx);
    let Some(menu) = board.initiative_menu.anchors.open(anchor, menu, window, cx) else {
        return;
    };
    cx.subscribe(&menu, move |board, _, event: &MenuEvent, cx| {
        if matches!(event, MenuEvent::Query(_)) {
            return;
        }
        board.initiative_menu.menu = None;
        if let MenuEvent::Pick(value) = event
            && let Some(hub) = &board.hub
        {
            let catalog = hub.read(cx).initiatives.catalog.clone();
            if catalog.read(cx).revision() == revision {
                if key == FLEET {
                    pick_fleet(board, value, cx);
                } else {
                    catalog.update(cx, |catalog, cx| catalog.pick(value, cx));
                }
            }
        }
        cx.notify();
    })
    .detach();
    board.initiative_menu.menu = Some(menu);
    board.initiative_menu.revision = revision;
    cx.notify();
}

fn choices(board: &Irc, key: &str, cx: &App) -> Option<(u64, MenuContents)> {
    let catalog = catalog(board, cx)?;
    let menu = if key == FLEET {
        fleet_menu(board, catalog, cx)?
    } else {
        catalog.menu()
    };
    Some((catalog.revision(), menu))
}

pub(crate) fn units(board: &Irc, cx: &App) -> impl Iterator<Item = OverflowUnit> {
    fleet_unit(board, cx)
        .into_iter()
        .chain(initiative_unit(board, cx))
}

pub(crate) fn navigator_controls(
    board: &Irc,
    mut navigator: workspace::Navigator,
    cx: &mut Context<Irc>,
) -> workspace::Navigator {
    let edge = workspace::text_edge(&Tokens::current(cx));
    if let Some(fleet) = fleet_button(board, true, cx) {
        navigator = navigator
            .section("Fleet")
            .child(div().px(edge).child(fleet));
    }
    if let Some(initiative) = button(board, true, cx) {
        navigator = navigator
            .section("Initiative")
            .child(div().px(edge).child(initiative));
    }
    navigator
}

pub(crate) fn dismiss_stale_picker(board: &Irc, cx: &mut Context<Irc>) {
    if is_stale(board, cx) {
        crate::dock::with_window(board, cx, |board, window, cx| {
            if is_stale(board, cx) {
                board.initiative_menu.dismiss(window, cx);
                cx.notify();
            }
        });
    }
}

/// Whether the chooser is open, wherever it is anchored, on a catalogue that
/// has changed since.
fn is_stale(board: &Irc, cx: &App) -> bool {
    board.initiative_menu.is_open()
        && catalog(board, cx)
            .is_none_or(|catalog| catalog.revision() != board.initiative_menu.revision)
}
