//! Pair a separate OpenCode Desktop client to the selected fleet.

use std::time::{Duration, Instant};

use gpui_kit::component::{Disableable as _, menu::PopupMenuItem};
use gpui_kit::{AnyElement, AppContext as _, ClipboardItem, Context, IntoElement as _};
use subspace_api_client::{Client, CrewPreference, OpenCodePairingShip, signed_in_generation};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::anchored;
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::lucide::IconName;
use url::Url;

use crate::{WebBoard, fleet_picker, fleet_sites::Service, fleet_words};

mod preference;
pub(crate) use preference::shortcut;
use preference::{choices, save};

const ROSTER_REFRESH: Duration = Duration::from_secs(60);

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
    preferred: Option<CrewPreference>,
    saving: bool,
    fetched_at: Option<Instant>,
    fetch_id: u64,
    failed: bool,
    pending: bool,
    feedback: Option<&'static str>,
}

impl Pairing {
    fn is_current(&self, scope: &Scope) -> bool {
        self.scope.as_ref() == Some(scope) && signed_in_generation() == Some(scope.account)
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
    let selection = fleet.zip(signed_in_generation());
    let pairing = &mut board.officer_pairing;
    if pairing
        .scope
        .as_ref()
        .map(|scope| (scope.fleet.as_str(), scope.account))
        != selection
    {
        let revision = pairing.revision.wrapping_add(1);
        let scope = selection.map(|(fleet, account)| Scope {
            fleet: fleet.to_owned(),
            account,
            revision,
        });
        *pairing = Pairing {
            scope,
            revision,
            ..Pairing::default()
        };
        cx.notify();
    }
    let Some(scope) = pairing.scope.clone() else {
        return;
    };
    if pairing.saving
        || pairing
            .fetched_at
            .is_some_and(|last| last.elapsed() < ROSTER_REFRESH)
    {
        return;
    }
    pairing.fetched_at = Some(Instant::now());
    pairing.fetch_id = pairing.fetch_id.wrapping_add(1);
    let fetch_id = pairing.fetch_id;
    fetch(scope, fetch_id, cx);
}

fn fetch(scope: Scope, fetch_id: u64, cx: &mut Context<WebBoard>) {
    cx.spawn(async move |board, cx| {
        let fleet = scope.fleet.clone();
        let offer = cx
            .background_spawn(async move { Client::new()?.opencode_pairing_offer(&fleet) })
            .await;
        let _ = board.update(cx, |board, cx| {
            let pairing = &mut board.officer_pairing;
            if !pairing.is_current(&scope) || pairing.fetch_id != fetch_id {
                return;
            }
            if let Ok(offer) = offer {
                let preferred = offer.preferred.clone();
                let ships = offer.ships();
                if pairing.failed || pairing.preferred != preferred || pairing.ships != ships {
                    pairing.failed = false;
                    pairing.preferred = preferred;
                    pairing.ships = ships;
                    cx.notify();
                }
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
    let universe = FleetUniverse::current(cx);
    let names: Vec<_> = pairing
        .ships
        .iter()
        .map(|ship| fleet_words::with_crew(universe, &ship.name, ship.crew.len()))
        .collect();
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
            id: name.into(),
            crew_ids: vec![member.into()],
            crew: vec![member.into()],
        });
        assert_eq!(choices(&ships[0])[0].crew_id, "Aster");
        let mut legacy = OpenCodePairingShip {
            id: "atlas".into(),
            name: "Atlas".into(),
            origin: ships[0].origin.clone(),
            crew: vec!["Aster".into()],
            crew_ids: vec![],
        };
        assert!(choices(&legacy).is_empty());
        legacy.crew_ids.push("stable".into());
        assert_eq!(choices(&legacy)[0].crew_id, "stable");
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
