//! The focused ship's checkouts, available without opening the inspector.

use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::{
    AnyElement, App, AppContext as _, Context, Entity, FocusHandle, Focusable as _,
    IntoElement as _, SharedString, WeakEntity, Window,
};
use subspace_client_fleet::{FleetApi, FleetSnapshot, FleetState, navigation::OpenCrewDiff};
use subspace_client_irc::BufferKey;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::contracts::{self, MessageKey};
use subspace_framework::dashboard::icon_button::IconButton;
use subspace_framework::dashboard::overflow_toolbar::{OverflowUnit, PopupEntry};
use subspace_framework::dashboard::panel::IconName;
use subspace_framework::dashboard::{BoardNavigation, DashboardEvent, Toast, anchored};

use crate::Irc;
use crate::live::ship::CheckoutRef;
use crate::live::{FleetLive, ShipLive};

pub(super) fn available(fleet: &str, cx: &App) -> bool {
    FleetApi::current(cx).is_some_and(|api| api.read(cx).supports_crew_diffs(fleet))
        && viewer_available(cx)
}

fn viewer_available(cx: &App) -> bool {
    contracts::navigation_target(crate::ID, MessageKey::request::<OpenCrewDiff>(), cx).is_some()
}

pub(super) fn navigation(
    buffer: &BufferKey,
    fleet: &str,
    ship: &str,
    member: &str,
    project: Option<&str>,
) -> BoardNavigation {
    let mut nav = OpenCrewDiff::navigation_for(fleet, ship, member, project);
    nav.origin = crate::back::place(buffer);
    nav
}

#[derive(Clone)]
struct Choice {
    label: String,
    identity: ChoiceIdentity,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ChoiceIdentity {
    target: BoardNavigation,
    reference: CheckoutRef,
}

fn choices(ship: &ShipLive, fleet: &str, buffer: &BufferKey) -> Vec<Choice> {
    let mut items = Vec::new();
    // Crew activity reorders the inspector. Keep the menu and its focus stable.
    let mut members: Vec<_> = ship.members.iter().collect();
    members.sort_by_key(|member| &member.id);
    for member in members {
        for checkout in &member.checkouts {
            items.push(Choice {
                label: format!("{} · {}", member.name, checkout.label),
                identity: ChoiceIdentity {
                    reference: checkout.reference.clone(),
                    target: navigation(
                        buffer,
                        fleet,
                        &ship.id,
                        &member.id,
                        checkout.project.as_deref(),
                    ),
                },
            });
        }
    }
    items
}

fn active_ship(snapshot: &FleetSnapshot, id: &str) -> Option<ShipLive> {
    let fleet = FleetLive::new(FleetState::Followed(snapshot.link), Some(snapshot));
    fleet.crew_diffs.then(|| fleet.ship(id)).flatten()
}

fn current(board: &Irc, activating: bool, cx: &App) -> Option<Vec<Choice>> {
    if board.comms.active || !viewer_available(cx) {
        return None;
    }
    let front = super::front(board, cx)?;
    let fleet = front.fleet_id.as_deref()?;
    // The toolbar follows the board's throttled projection. At activation
    // a newer snapshot can already be waiting in the fleet stream.
    let ship = if activating {
        let super::Subject::Ship { captain } = &front.subject else {
            return None;
        };
        let snapshot = FleetApi::current(cx)?.read(cx).snapshot(fleet)?;
        active_ship(&snapshot, captain)?
    } else {
        front.fleet.as_ref().filter(|fleet| fleet.crew_diffs)?;
        front.ship()?
    };
    Some(choices(&ship, fleet, &front.buffer))
}

impl Choice {
    fn open(&self, owner: &WeakEntity<Irc>, cx: &mut App) {
        // A live update can replace the selected checkout while a menu is open.
        _ = owner.update(cx, |board, cx| {
            let items = current(board, true, cx).unwrap_or_default();
            if items.iter().any(|item| self.identity == item.identity) {
                cx.emit(DashboardEvent::Navigate(self.identity.target.clone()));
            } else {
                cx.emit(DashboardEvent::Toast(Toast::info(
                    "This checkout has changed. Choose a crew diff again.",
                )));
            }
        });
    }

    fn item(&self, owner: &WeakEntity<Irc>) -> PopupMenuItem {
        let (choice, owner) = (self.clone(), owner.clone());
        PopupMenuItem::new(format!("View diff · {}", self.label))
            .icon(IconName::FileDiff)
            .on_click(move |_, _, cx| choice.open(&owner, cx))
    }
}

/// Keep the same destinations in the toolbar's narrow-window overflow.
pub(crate) fn unit(board: &Irc, cx: &Context<Irc>) -> Option<OverflowUnit> {
    let items = current(board, false, cx)?;
    checkout_unit(items, board.me.clone(), board.focus.clone())
}

fn checkout_unit(
    items: Vec<Choice>,
    owner: WeakEntity<Irc>,
    fallback: FocusHandle,
) -> Option<OverflowUnit> {
    let label = match items.len() {
        0 => return None,
        1 => "View diff",
        _ => "Crew diffs",
    };
    // The overflow projection reuses handlers by unit key and position.
    // Rebuild it on checkout changes, even for identical shortened labels.
    let key = overflow_key(&items);
    let mount_key = SharedString::from(format!("control:{key}"));
    let entries = overflow_entries(&items, &owner);
    let multiple = items.len() > 1;
    let button = move || {
        action_button(
            "irc-crew-diffs",
            Intent::Quiet,
            Some(IconName::FileDiff),
            label,
        )
        .dropdown_caret(multiple)
    };
    Some(
        OverflowUnit::inline(
            key,
            OverflowUnit::UNMEASURED_WIDTH,
            move |window, cx| {
                let anchor = mounted_anchor(mount_key.clone(), &fallback, window, cx);
                _ = owner.update(cx, |board, _| {
                    board.crew_diff_menu = Some(anchor.downgrade())
                });
                inline_button(button(), items.clone(), owner.clone(), &anchor)
            },
            entries,
        )
        .with_measure(move |_, _| button().into_any_element()),
    )
}

fn inline_button(
    button: IconButton,
    items: Vec<Choice>,
    owner: WeakEntity<Irc>,
    anchor: &Entity<anchored::Anchor>,
) -> AnyElement {
    if let [choice] = items.as_slice() {
        let choice = choice.clone();
        let button = button
            .tooltip(choice.label.clone())
            .accessibility_label(format!("View diff for {}", choice.label))
            .on_click(move |_, _, cx| choice.open(&owner, cx));
        return anchored::trigger(anchor, button).into_any_element();
    }
    anchored::dropdown_menu(button, move |menu, _, _| {
        items.iter().fold(menu.scrollable(true), |menu, choice| {
            menu.item(choice.item(&owner))
        })
    })
    .with_anchor(anchor)
    .into_any_element()
}

fn mounted_anchor(
    key: SharedString,
    fallback: &FocusHandle,
    window: &mut Window,
    cx: &mut App,
) -> Entity<anchored::Anchor> {
    // Window state retires when a checkout changes or the control moves to overflow.
    let mount = window.use_keyed_state(key, cx, |window, cx| {
        let fallback = fallback.clone();
        cx.on_release_in(
            window,
            move |anchor: &mut Entity<anchored::Anchor>, window, cx| {
                let trigger = anchor.focus_handle(cx);
                anchor.update(cx, |anchor, cx| anchor.dismiss(window, cx));
                if trigger.is_focused(window)
                    && !trigger.is_rendered(window)
                    && fallback.is_rendered(window)
                {
                    fallback.focus(window, cx);
                }
            },
        )
        .detach();
        cx.new(anchored::Anchor::new)
    });
    mount.read(cx).clone()
}

fn overflow_entries(items: &[Choice], owner: &WeakEntity<Irc>) -> Vec<PopupEntry> {
    items
        .iter()
        .cloned()
        .map(|item| {
            let owner = owner.clone();
            PopupEntry::new(move || item.item(&owner))
        })
        .collect()
}

fn overflow_key(items: &[Choice]) -> String {
    let identity: Vec<_> = items.iter().map(|item| &item.identity).collect();
    format!("irc-crew-diffs-{identity:?}")
}

#[cfg(test)]
mod focus_tests;

#[cfg(test)]
mod tests {
    use super::{FleetLive, FleetState, OpenCrewDiff, active_ship, choices, overflow_key};
    use crate::live::{ship, tests::snapshot};
    use subspace_client_fleet::Link;
    use subspace_client_irc::{BufferKey, NetworkId, Target};

    #[test]
    fn activation_requires_a_live_overview_and_capability_in_the_same_read() {
        let mut feed = snapshot();
        let id = "aurora-lark";
        assert!(active_ship(&feed, id).is_none());
        let state = FleetState::Followed(Link::Live);
        let before = FleetLive::new(state.clone(), Some(&feed));
        feed.overview.as_mut().unwrap().gateway = Some(
            serde_json::from_value(serde_json::json!({
                "features": [{"key":"api.crewDiffs", "enabled":true}]
            }))
            .unwrap(),
        );
        let after = FleetLive::new(state, Some(&feed));
        assert!(after.crew_diffs);
        assert_ne!(before, after, "a capability update redraws Channels");
        assert!(active_ship(&feed, id).is_some());
        feed.link = Link::Reconnecting;
        assert!(active_ship(&feed, id).is_none());
        feed.link = Link::Polling;
        assert!(active_ship(&feed, id).is_some());
        feed.overview.as_mut().unwrap().overview_stale = true;
        assert!(active_ship(&feed, id).is_none());
    }

    #[test]
    fn only_current_checkouts_offer_a_round_trip_to_the_exact_project() {
        let mut feed = snapshot();
        let buffer = BufferKey {
            network: NetworkId("example".into()),
            target: Target::Channel("#example-ship".into()),
        };
        let id = "aurora-lark";
        feed.ships.get_mut(id).unwrap().crew_members[0].contexts =
            serde_json::from_value(serde_json::json!([
                {"project":"portal","git":{"branch":"feature/search","repository":"example/portal"}},
                {"git":{"head":"123456789abc"}},
                {"project":"other","git":{"error":"No repository"}},
                {"project":"unprovisioned"}
            ]))
            .unwrap();
        let items = choices(&ship::of(&feed, id).unwrap(), "example", &buffer);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].label, "Talon · portal · feature/search");
        assert!(items[1].label.contains("Detached at 123456789abc"));
        for (item, project) in items.iter().zip([Some("portal"), None]) {
            let route = OpenCrewDiff::parse(&item.identity.target.url).unwrap();
            assert_eq!(route.fleet, "example");
            assert_eq!(route.ship, id);
            assert_eq!(route.member, "talon");
            assert_eq!(route.project.as_deref(), project);
            assert_eq!(item.identity.target.origin, crate::back::place(&buffer));
        }
        let prefix = "example".repeat(24);
        let mut switched = |suffix: &str| {
            feed.ships.get_mut(id).unwrap().crew_members[0].contexts[0]
                .git
                .as_mut()
                .unwrap()
                .branch = Some(format!("{prefix}/{suffix}"));
            choices(&ship::of(&feed, id).unwrap(), "example", &buffer).remove(0)
        };
        let old = switched("old");
        let new = switched("new");
        assert_eq!(old.label, new.label);
        assert_ne!(old.identity, new.identity);
        assert_ne!(
            overflow_key(&[old]),
            overflow_key(std::slice::from_ref(&new))
        );
        feed.ships.get_mut(id).unwrap().crew_members[0].contexts[0]
            .git
            .as_mut()
            .unwrap()
            .repository = Some("example/replacement".into());
        let repointed = choices(&ship::of(&feed, id).unwrap(), "example", &buffer).remove(0);
        assert_eq!(new.identity.target, repointed.identity.target);
        assert_eq!(new.label, repointed.label);
        assert_ne!(new.identity, repointed.identity);
        assert_ne!(overflow_key(&[new]), overflow_key(&[repointed]));
        feed.ships.get_mut(id).unwrap().detail_stale = true;
        assert!(choices(&ship::of(&feed, id).unwrap(), "example", &buffer).is_empty());
    }
}
