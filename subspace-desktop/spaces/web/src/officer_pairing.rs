//! Pair a separate OpenCode Desktop client to the selected fleet.

use gpui_kit::component::{Disableable as _, menu::PopupMenuItem};
use gpui_kit::{AnyElement, AppContext as _, ClipboardItem, Context, IntoElement as _};
use subspace_api_client::{Client, OpenCodePairingShip, signed_in_generation};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::anchored;
use subspace_framework::lucide::IconName;
use url::Url;

use crate::{WebBoard, fleet_picker, fleet_sites::Service};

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
    pending: bool,
    feedback: Option<&'static str>,
}

impl Pairing {
    fn is_current(&self, scope: &Scope) -> bool {
        self.scope.as_ref() == Some(scope) && signed_in_generation() == Some(scope.account)
    }

    fn ship(&self, address: &str) -> Option<&OpenCodePairingShip> {
        let origin = Url::parse(address).ok()?.origin();
        self.ships
            .iter()
            .find(|ship| Url::parse(&ship.origin).is_ok_and(|url| url.origin() == origin))
    }
}

pub(crate) fn refresh(board: &mut WebBoard, fleet: Option<&str>, cx: &mut Context<WebBoard>) {
    if board.fleet_site != Some(Service::OfficerCode) {
        return;
    }
    let selection = fleet.zip(signed_in_generation());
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
        let offer = cx
            .background_spawn(async move { Client::new()?.opencode_pairing_offer(&fleet) })
            .await;
        let _ = board.update(cx, |board, cx| {
            if board.officer_pairing.is_current(&scope)
                && let Ok(offer) = offer
            {
                board.officer_pairing.ships = offer.ships();
                cx.notify();
            }
        });
    })
    .detach();
}

pub(crate) fn control(board: &WebBoard, cx: &mut Context<WebBoard>) -> Option<AnyElement> {
    let pairing = &board.officer_pairing;
    let scope = pairing.scope.as_ref()?.clone();
    if pairing.ships.is_empty() || !pairing.is_current(&scope) {
        return None;
    }
    let names: Vec<_> = pairing.ships.iter().map(ship_label).collect();
    let owner = cx.weak_entity();
    let label = if pairing.pending {
        "Creating pairing link…"
    } else {
        pairing.feedback.unwrap_or("Pair OpenCode Desktop…")
    };
    let button = action_button(
        "officer-code-pair-desktop",
        Intent::Neutral,
        Some(IconName::Link),
        label,
    )
    .disabled(pairing.pending)
    .dropdown_caret(true);
    Some(
        anchored::dropdown_menu(button, move |menu, window, cx| {
            fleet_picker::cover(&owner, WebBoard::set_native_menu, window, cx);
            let owner = owner.clone();
            let scope = scope.clone();
            let copy_label = match names.len() {
                1 => "Copy link for one ship".to_owned(),
                count => format!("Copy link for {count} ships"),
            };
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

fn ship_label(ship: &OpenCodePairingShip) -> String {
    if ship.crew.is_empty() {
        return ship.name.clone();
    }
    format!("{} · {} crew", ship.name, ship.crew.len())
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
    let ship = pairing.ship(origin)?;
    if ship.crew.is_empty() {
        return None;
    }
    let names = ship.crew.clone();
    let owner = cx.weak_entity();
    let button = action_button(
        "opencode-ship-crew",
        Intent::Neutral,
        Some(IconName::Users),
        format!("Crew ({})", names.len()),
    )
    .accessibility_label(format!("Crew on {}", ship.name))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crew_is_scoped_to_the_selected_ship() {
        let pairing = Pairing {
            ships: [
                ("Atlas", "https://atlas.example.test", "Aster"),
                ("Beacon", "https://beacon.example.test", "Birch"),
            ]
            .into_iter()
            .map(|(name, origin, member)| OpenCodePairingShip {
                name: name.into(),
                origin: origin.into(),
                crew: vec![member.into()],
            })
            .collect(),
            ..Pairing::default()
        };
        assert_eq!(
            pairing.ship("https://atlas.example.test/").unwrap().crew,
            ["Aster"]
        );
        assert_eq!(
            pairing.ship("https://beacon.example.test").unwrap().crew,
            ["Birch"]
        );
        assert!(pairing.ship("https://unavailable.example.test").is_none());
    }
}

fn issue(board: &mut WebBoard, scope: Scope, cx: &mut Context<WebBoard>) {
    let pairing = &mut board.officer_pairing;
    if pairing.pending || !pairing.is_current(&scope) {
        return;
    }
    pairing.pending = true;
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
            pairing.pending = false;
            pairing.feedback = Some(match link {
                Ok(link) => {
                    cx.write_to_clipboard(ClipboardItem::new_string(link.expose().to_owned()));
                    "Fleet pairing link copied"
                }
                Err(_) => "Pairing failed. Try again…",
            });
            cx.notify();
        });
    })
    .detach();
}
