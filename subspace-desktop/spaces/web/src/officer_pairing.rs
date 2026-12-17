//! Pair a separate OpenCode Desktop client to the selected fleet.

mod plugin;

use gpui_kit::component::{Disableable as _, menu::PopupMenuItem};
use gpui_kit::{AnyElement, AppContext as _, ClipboardItem, Context, IntoElement as _};
use subspace_api_client::{Client, OpenCodePairingShip, signed_in_generation};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::anchored;
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::lucide::IconName;
use url::Url;

use crate::{WebBoard, fleet_picker, fleet_sites::Service, fleet_words};

#[derive(Clone, PartialEq, Eq)]
struct Scope {
    fleet: String,
    account: u64,
    revision: u64,
}

#[derive(Default)]
pub(crate) struct Pairing {
    scope: Option<Scope>,
    revision: u64,
    ships: Vec<OpenCodePairingShip>,
    pending: Option<&'static str>,
    plugin: Option<plugin::Action>,
    feedback: Option<&'static str>,
}

fn account(fleet: &str) -> Option<u64> {
    if capture(fleet) {
        return Some(0);
    }
    signed_in_generation()
}

fn capture(fleet: &str) -> bool {
    cfg!(debug_assertions)
        && std::env::var_os("SUBSPACE_CAPTURE_DIR").is_some()
        && crate::fleet_sites::officers(fleet).is_some_and(|roster| {
            roster
                .values()
                .all(|ship| ship.url.ends_with(".example.test/"))
        })
}

impl Pairing {
    fn is_current(&self, scope: &Scope) -> bool {
        self.scope.as_ref() == Some(scope) && account(&scope.fleet) == Some(scope.account)
    }
}

fn ship_at_origin<'a>(
    ships: &'a [OpenCodePairingShip],
    address: &str,
) -> Option<&'a OpenCodePairingShip> {
    let origin = Url::parse(address).ok()?.origin();
    ships
        .iter()
        .find(|ship| Url::parse(&ship.origin).is_ok_and(|url| url.origin() == origin))
}

pub(crate) fn refresh(board: &mut WebBoard, fleet: Option<&str>, cx: &mut Context<WebBoard>) {
    if board.fleet_site != Some(Service::OfficerCode) {
        return;
    }
    let selection = fleet.and_then(|id| Some((id, account(id)?)));
    let previous = board.officer_pairing.scope.as_ref();
    if previous.map(|scope| (scope.fleet.as_str(), scope.account)) == selection {
        return;
    }
    let revision = board.officer_pairing.revision.wrapping_add(1);
    let scope = selection.map(|(fleet, account)| Scope {
        fleet: fleet.to_owned(),
        account,
        revision,
    });
    board.officer_pairing = Pairing {
        scope: scope.clone(),
        revision,
        ..Pairing::default()
    };
    cx.notify();
    let Some(scope) = scope else {
        return;
    };
    cx.spawn(async move |board, cx| {
        let fleet = scope.fleet.clone();
        let (offer, action) = cx
            .background_spawn(async move {
                let offer = ships(&fleet);
                let action = (!offer.is_empty()).then(plugin::action).flatten();
                (offer, action)
            })
            .await;
        let _ = board.update(cx, |board, cx| {
            if board.officer_pairing.is_current(&scope) {
                board.officer_pairing.ships = offer;
                board.officer_pairing.plugin = action;
                cx.notify();
            }
        });
    })
    .detach();
}

fn ships(fleet: &str) -> Vec<OpenCodePairingShip> {
    // The isolated HTTP capture server cannot issue HTTPS pairing links.
    if capture(fleet)
        && let Some(roster) = crate::fleet_sites::officers(fleet)
    {
        return roster
            .values()
            .map(|ship| OpenCodePairingShip {
                name: ship.name.clone(),
                origin: ship.url.clone(),
                crew: vec![],
            })
            .collect();
    }
    Client::new()
        .and_then(|client| client.opencode_pairing_offer(fleet))
        .map(|offer| offer.ships())
        .unwrap_or_default()
}

pub(crate) fn control(board: &WebBoard, cx: &mut Context<WebBoard>) -> Option<AnyElement> {
    let pairing = &board.officer_pairing;
    let scope = pairing.scope.as_ref()?.clone();
    if pairing.ships.is_empty() || !pairing.is_current(&scope) {
        return None;
    }
    let universe = FleetUniverse::current(cx);
    let names: Vec<_> = pairing
        .ships
        .iter()
        .map(|ship| fleet_words::with_crew(universe, &ship.name, ship.crew.len()))
        .collect();
    let owner = cx.weak_entity();
    let action = pairing.plugin;
    let label = pairing
        .pending
        .or(pairing.feedback)
        .unwrap_or("Pair OpenCode Desktop…");
    let button = action_button(
        "officer-code-pair-desktop",
        Intent::Neutral,
        Some(IconName::Link),
        label,
    )
    .disabled(pairing.pending.is_some())
    .dropdown_caret(true);
    Some(
        anchored::dropdown_menu(button, move |menu, window, cx| {
            fleet_picker::cover(&owner, WebBoard::set_native_menu, window, cx);
            let menu = if let Some(action) = action {
                let owner = owner.clone();
                let scope = scope.clone();
                menu.item(
                    PopupMenuItem::new(action.label())
                        .disabled(action == plugin::Action::External)
                        .on_click(move |_, _, cx| {
                            let _ = owner
                                .update(cx, |board, cx| install(board, scope.clone(), action, cx));
                        }),
                )
                .separator()
            } else {
                menu
            };
            let owner = owner.clone();
            let scope = scope.clone();
            let copy_label = fleet_words::copy_links(universe, names.len());
            let menu = menu
                .item(PopupMenuItem::new(copy_label).on_click(move |_, _, cx| {
                    let _ = owner.update(cx, |board, cx| issue(board, scope.clone(), cx));
                }))
                .separator();
            names.iter().fold(menu, |menu, name| {
                menu.item(PopupMenuItem::new(name.clone()).disabled(true))
            })
        })
        .into_any_element(),
    )
}

pub(crate) fn crew(
    board: &WebBoard,
    ship_origin: Option<&str>,
    cx: &mut Context<WebBoard>,
) -> Option<AnyElement> {
    let pairing = &board.officer_pairing;
    let scope = pairing.scope.as_ref()?;
    if !pairing.is_current(scope) {
        return None;
    }
    let origin = ship_origin?;
    let ship = ship_at_origin(&pairing.ships, origin)?;
    if ship.crew.is_empty() {
        return None;
    }
    let names = ship.crew.clone();
    let owner = cx.weak_entity();
    let (label, spoken) =
        fleet_words::crew_menu(FleetUniverse::current(cx), &ship.name, names.len());
    let button = action_button(
        "opencode-ship-crew",
        Intent::Neutral,
        Some(IconName::Users),
        label,
    )
    .accessibility_label(spoken)
    .dropdown_caret(true);
    Some(
        anchored::dropdown_menu(button, move |menu, window, cx| {
            fleet_picker::cover(&owner, WebBoard::set_native_menu, window, cx);
            names.iter().fold(menu, |menu, name| {
                menu.item(PopupMenuItem::new(name.clone()).disabled(true))
            })
        })
        .into_any_element(),
    )
}

fn install(board: &mut WebBoard, scope: Scope, action: plugin::Action, cx: &mut Context<WebBoard>) {
    let pairing = &mut board.officer_pairing;
    if pairing.pending.is_some() || !pairing.is_current(&scope) || pairing.plugin != Some(action) {
        return;
    }
    pairing.pending = Some("Setting up plugin…");
    cx.notify();
    cx.spawn(async move |board, cx| {
        let (installed, next) = cx
            .background_spawn(async move { (plugin::install(action), plugin::action()) })
            .await;
        let _ = board.update(cx, |board, cx| {
            let pairing = &mut board.officer_pairing;
            if pairing.is_current(&scope) {
                pairing.pending = None;
                pairing.plugin = next;
                pairing.feedback = Some(if installed {
                    "Restart OpenCode to pair…"
                } else {
                    "Plugin setup failed. Retry…"
                });
                cx.notify();
            }
        });
    })
    .detach();
}

fn issue(board: &mut WebBoard, scope: Scope, cx: &mut Context<WebBoard>) {
    if capture(&scope.fleet) {
        return;
    }
    let pairing = &mut board.officer_pairing;
    if pairing.pending.is_some() || !pairing.is_current(&scope) {
        return;
    }
    pairing.pending = Some("Creating pairing link…");
    pairing.feedback = None;
    cx.notify();
    cx.spawn(async move |board, cx| {
        let fleet = scope.fleet.clone();
        let link = cx
            .background_spawn(async move { Client::new()?.opencode_pairing_link(&fleet) })
            .await;
        let _ = board.update(cx, |board, cx| {
            let pairing = &mut board.officer_pairing;
            if !pairing.is_current(&scope) {
                return;
            }
            pairing.pending = None;
            pairing.feedback = Some(match link {
                Ok(link) => {
                    cx.write_to_clipboard(ClipboardItem::new_string(link.expose().to_owned()));
                    "Pairing link copied"
                }
                Err(_) => "Pairing failed. Try again…",
            });
            cx.notify();
        });
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crew_is_scoped_to_the_selected_ship() {
        let ships = [
            ("Atlas", "https://atlas.example.test", "Aster"),
            ("Beacon", "https://beacon.example.test", "Birch"),
        ]
        .map(|(name, origin, member)| OpenCodePairingShip {
            name: name.into(),
            origin: origin.into(),
            crew: vec![member.into()],
        });
        assert_eq!(
            ship_at_origin(&ships, "https://atlas.example.test/")
                .unwrap()
                .crew,
            ["Aster"]
        );
        assert_eq!(
            ship_at_origin(&ships, "https://beacon.example.test")
                .unwrap()
                .crew,
            ["Birch"]
        );
        assert!(ship_at_origin(&ships, "https://unavailable.example.test").is_none());
    }
}
