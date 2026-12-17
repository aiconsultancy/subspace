//! Refresh the fleet pairing offer without disturbing an active preference save.

use std::time::{Duration, Instant};

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::{Client, CrewPreference, OpenCodePairingShip};

use super::{Pairing, Scope, WebBoard, account, capture, plugin};
use crate::fleet_sites::Service;

const ROSTER_REFRESH: Duration = Duration::from_secs(60);

pub(crate) fn refresh(board: &mut WebBoard, fleet: Option<&str>, cx: &mut Context<WebBoard>) {
    if board.fleet_site != Some(Service::OfficerCode) {
        return;
    }
    let selection = fleet.and_then(|id| Some((id, account(id)?)));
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
        let (offer, action) = cx
            .background_spawn(async move {
                let offer = roster(&fleet);
                let action = offer
                    .as_ref()
                    .filter(|(ships, _)| !ships.is_empty())
                    .and_then(|_| plugin::action());
                (offer, action)
            })
            .await;
        let _ = board.update(cx, |board, cx| {
            let pairing = &mut board.officer_pairing;
            if !pairing.is_current(&scope) || pairing.fetch_id != fetch_id {
                return;
            }
            let Some((ships, preferred)) = offer else {
                return;
            };
            if pairing.failed
                || pairing.plugin != action
                || pairing.preferred != preferred
                || pairing.ships != ships
            {
                pairing.failed = false;
                pairing.plugin = action;
                pairing.preferred = preferred;
                pairing.ships = ships;
                cx.notify();
            }
        });
    })
    .detach();
}

fn roster(fleet: &str) -> Option<(Vec<OpenCodePairingShip>, Option<CrewPreference>)> {
    // The isolated HTTP capture server cannot issue HTTPS pairing links.
    if capture(fleet)
        && let Some(roster) = crate::fleet_sites::officers(fleet)
    {
        return Some((
            roster
                .values()
                .map(|ship| OpenCodePairingShip {
                    id: String::new(),
                    crew_ids: vec![],
                    name: ship.name.clone(),
                    origin: ship.url.clone(),
                    crew: vec![],
                })
                .collect(),
            None,
        ));
    }
    Client::new()
        .and_then(|client| client.opencode_pairing_offer(fleet))
        .ok()
        .map(|offer| {
            let preferred = offer.preferred.clone();
            (offer.ships(), preferred)
        })
}
