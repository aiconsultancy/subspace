//! Operator preference writes and navigation to a configured crew member's ship.

use gpui_kit::component::{Disableable as _, menu::PopupMenuItem};
use gpui_kit::{AnyElement, AppContext as _, Context, IntoElement as _};
use subspace_api_client::{Client, CrewPreference, OpenCodePairingShip, signed_in_generation};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::anchored;
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::lucide::IconName;

use crate::{fleet_picker, fleet_words};

use super::{Pairing, Scope, WebBoard, ship_at_origin};

pub(super) fn choices(ship: &OpenCodePairingShip) -> Vec<CrewPreference> {
    if ship.id.is_empty() || ship.crew_ids.len() != ship.crew.len() {
        return Vec::new();
    }
    ship.crew_ids
        .iter()
        .map(|id| CrewPreference {
            officer_id: ship.id.clone(),
            crew_id: id.clone(),
        })
        .collect()
}

fn save(
    board: &mut WebBoard,
    scope: Scope,
    choice: Option<CrewPreference>,
    cx: &mut Context<WebBoard>,
) {
    let pairing = &mut board.officer_pairing;
    if pairing.saving || !pairing.is_current(&scope) {
        return;
    }
    pairing.fetch_id = pairing.fetch_id.wrapping_add(1);
    pairing.saving = true;
    pairing.failed = false;
    cx.notify();
    cx.spawn(async move |board, cx| {
        let fleet = scope.fleet.clone();
        let account = scope.account;
        let result = cx
            .background_spawn(async move {
                let client = Client::new().ok()?;
                if signed_in_generation() != Some(account) {
                    return None;
                }
                client.set_preferred_crew(&fleet, choice.as_ref()).ok()
            })
            .await;
        let _ = board.update(cx, |board, cx| {
            let pairing = &mut board.officer_pairing;
            if !pairing.is_current(&scope) {
                return;
            }
            pairing.saving = false;
            pairing.failed = result.is_none();
            if let Some(offer) = result {
                pairing.preferred = offer.preferred.clone();
                pairing.ships = offer.ships();
            }
            cx.notify();
        });
    })
    .detach();
}

pub(crate) fn shortcut(board: &WebBoard, cx: &mut Context<WebBoard>) -> Option<AnyElement> {
    let pairing = &board.officer_pairing;
    let scope = pairing.scope.as_ref()?.clone();
    if !pairing.is_current(&scope) {
        return None;
    }
    let preferred = pairing.preferred.as_ref()?;
    let ship = pairing
        .ships
        .iter()
        .find(|ship| ship.id == preferred.officer_id)?;
    let index = ship
        .crew_ids
        .iter()
        .position(|id| id == &preferred.crew_id)?;
    let member = ship.crew.get(index)?;
    // The catalogue identifies a ship, not a repository or a native session.
    // Always navigate through the configured origin and leave the session picker intact.
    let roster = crate::fleet_sites::officers(&scope.fleet)?;
    let id = roster
        .iter()
        .find(|(_, officer)| {
            ship_at_origin(&pairing.ships, &officer.url)
                .is_some_and(|candidate| candidate.id == ship.id)
        })?
        .0
        .clone();
    let preferred = preferred.clone();
    Some(
        action_button(
            "opencode-my-crew",
            Intent::Neutral,
            Some(IconName::Users),
            format!("My Crew · {member}"),
        )
        .on_click(cx.listener(move |board, _, window, cx| {
            if board.officer_pairing.is_current(&scope)
                && board.officer_pairing.preferred.as_ref() == Some(&preferred)
            {
                board.select_officer(&scope.fleet, &id, window, cx);
            }
        }))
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
    Some(crew_menu(pairing, scope.clone(), ship, cx))
}

fn roster_button(
    ship: &OpenCodePairingShip,
    failed: bool,
    cx: &Context<WebBoard>,
) -> subspace_framework::dashboard::icon_button::IconButton {
    let (label, spoken) =
        fleet_words::crew_menu(FleetUniverse::current(cx), &ship.name, ship.crew.len());
    action_button(
        "opencode-ship-crew",
        Intent::Neutral,
        Some(IconName::Users),
        if failed {
            "Save failed. Retry…".into()
        } else {
            label
        },
    )
    .accessibility_label(spoken)
    .dropdown_caret(true)
}

fn crew_menu(
    pairing: &Pairing,
    scope: Scope,
    ship: &OpenCodePairingShip,
    cx: &mut Context<WebBoard>,
) -> AnyElement {
    let button = roster_button(ship, pairing.failed, cx);
    let names = ship.crew.clone();
    let choices = choices(ship);
    let preferred = pairing.preferred.clone();
    let saving = pairing.saving;
    let owner = cx.weak_entity();
    anchored::dropdown_menu(button, move |menu, window, cx| {
        fleet_picker::cover(&owner, WebBoard::set_native_menu, window, cx);
        let menu = names.iter().enumerate().fold(menu, |menu, (index, name)| {
            let Some(choice) = choices.get(index).cloned() else {
                return menu.item(PopupMenuItem::new(name.clone()).disabled(true));
            };
            let (owner, scope) = (owner.clone(), scope.clone());
            menu.item(
                PopupMenuItem::new(format!("Set My Crew to {name}"))
                    .checked(Some(&choice) == preferred.as_ref())
                    .disabled(saving)
                    .on_click(move |_, _, cx| {
                        let _ = owner.update(cx, |board, cx| {
                            save(board, scope.clone(), Some(choice.clone()), cx)
                        });
                    }),
            )
        });
        if preferred.is_none() {
            return menu;
        }
        let (owner, scope) = (owner.clone(), scope.clone());
        menu.separator().item(
            PopupMenuItem::new("Clear My Crew")
                .disabled(saving)
                .on_click(move |_, _, cx| {
                    let _ = owner.update(cx, |board, cx| save(board, scope.clone(), None, cx));
                }),
        )
    })
    .into_any_element()
}
