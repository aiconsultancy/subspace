//! The focused ship's checkouts, available without opening the inspector.

use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::{
    AnyElement, App, AppContext as _, Context, Entity, FocusHandle, Focusable as _,
    IntoElement as _, SharedString, WeakEntity, Window,
};
use subspace_client_fleet::model::CrewContext;
use subspace_client_fleet::{FleetApi, FleetSnapshot, FleetState, navigation::OpenCrewDiff};
use subspace_client_irc::BufferKey;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::contracts::{self, MessageKey};
use subspace_framework::dashboard::icon_button::IconButton;
use subspace_framework::dashboard::overflow_toolbar::{OverflowUnit, PopupEntry};
use subspace_framework::dashboard::panel::IconName;
use subspace_framework::dashboard::{BoardNavigation, DashboardEvent, Toast, anchored};

use crate::Irc;
use crate::live::ShipLive;
use crate::live::ship::{CheckoutRef, detail_current};

use super::{Front, Subject};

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
    route: OpenCrewDiff,
    buffer: BufferKey,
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
                    buffer: buffer.clone(),
                    route: OpenCrewDiff {
                        fleet: fleet.into(),
                        ship: ship.id.clone(),
                        member: member.id.clone(),
                        project: checkout.project.clone(),
                    },
                },
            });
        }
    }
    items
}

fn active_context<'a>(
    snapshot: &'a FleetSnapshot,
    route: &OpenCrewDiff,
) -> Option<&'a CrewContext> {
    let overview = snapshot.overview.as_ref()?;
    if overview.overview_stale
        || !FleetState::Followed(snapshot.link).is_live()
        || !snapshot.supports_crew_diffs()
    {
        return None;
    }
    let ship = overview.ships.iter().find(|ship| ship.id == route.ship)?;
    let detail = snapshot
        .ships
        .get(&ship.id)
        .filter(|detail| detail_current(ship, detail))?;
    let member = detail
        .crew_members
        .iter()
        .find(|member| member.id == route.member)?;
    member
        .contexts
        .iter()
        .find(|context| context.project == route.project)
}

fn diff_front(board: &Irc, cx: &App) -> Option<Front> {
    if !board.comms.active && viewer_available(cx) {
        return super::front(board, cx);
    }
    None
}

impl ChoiceIdentity {
    fn snapshot(&self, board: &Irc, cx: &App) -> Option<FleetSnapshot> {
        let front = diff_front(board, cx)?;
        let Subject::Ship { captain } = &front.subject else {
            return None;
        };
        let fleet = front.fleet_id.as_deref()?;
        if self.buffer != front.buffer
            || self.route.fleet != fleet
            || !self.route.ship.eq_ignore_ascii_case(captain)
        {
            return None;
        }
        FleetApi::current(cx)?.read(cx).snapshot(fleet)
    }

    fn navigation(&self) -> BoardNavigation {
        let route = &self.route;
        navigation(
            &self.buffer,
            &route.fleet,
            &route.ship,
            &route.member,
            route.project.as_deref(),
        )
    }

    fn activation(&self, snapshot: Option<&FleetSnapshot>) -> DashboardEvent {
        if snapshot
            .and_then(|snapshot| active_context(snapshot, &self.route))
            .is_some_and(|context| self.reference.matches(context))
        {
            DashboardEvent::Navigate(self.navigation())
        } else {
            DashboardEvent::Toast(Toast::info(
                "This checkout has changed. Choose a crew diff again.",
            ))
        }
    }

    fn open(&self, owner: &WeakEntity<Irc>, cx: &mut App) {
        // The toolbar follows the board's throttled projection. Read the
        // live feed again in case the checkout changed since that render.
        _ = owner.update(cx, |board, cx| {
            let snapshot = self.snapshot(board, cx);
            cx.emit(self.activation(snapshot.as_ref()));
        });
    }
}

impl Choice {
    fn item(&self, owner: &WeakEntity<Irc>) -> PopupMenuItem {
        let (identity, owner) = (self.identity.clone(), owner.clone());
        PopupMenuItem::new(format!("View diff · {}", self.label))
            .icon(IconName::FileDiff)
            .on_click(move |_, _, cx| identity.open(&owner, cx))
    }
}

/// Keep the same destinations in the toolbar's narrow-window overflow.
pub(crate) fn unit(board: &Irc, cx: &Context<Irc>) -> Option<OverflowUnit> {
    let front = diff_front(board, cx)?;
    let fleet = front.fleet_id.as_deref()?;
    front.fleet.as_ref().filter(|fleet| fleet.crew_diffs)?;
    let items = choices(&front.ship()?, fleet, &front.buffer);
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
        let identity = choice.identity.clone();
        let button = button
            .tooltip(choice.label.clone())
            .accessibility_label(format!("View diff for {}", choice.label))
            .on_click(move |_, _, cx| identity.open(&owner, cx));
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
    use super::{DashboardEvent, FleetState, OpenCrewDiff, active_context, choices, overflow_key};
    use crate::live::{FleetLive, ship, tests::snapshot};
    use subspace_client_fleet::Link;
    use subspace_client_irc::{BufferKey, NetworkId, Target};

    #[test]
    fn activation_requires_a_live_overview_and_capability_in_the_same_read() {
        let mut feed = snapshot();
        let route = OpenCrewDiff {
            fleet: "example".into(),
            ship: "aurora-lark".into(),
            member: "talon".into(),
            project: Some("nav".into()),
        };
        assert!(active_context(&feed, &route).is_none());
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
        assert!(active_context(&feed, &route).is_some());
        feed.link = Link::Reconnecting;
        assert!(active_context(&feed, &route).is_none());
        feed.link = Link::Polling;
        assert!(active_context(&feed, &route).is_some());
        feed.overview.as_mut().unwrap().overview_stale = true;
        assert!(active_context(&feed, &route).is_none());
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
            let target = item.identity.navigation();
            let route = OpenCrewDiff::parse(&target.url).unwrap();
            assert_eq!(route.fleet, "example");
            assert_eq!(route.ship, id);
            assert_eq!(route.member, "talon");
            assert_eq!(route.project.as_deref(), project);
            assert_eq!(target.origin, crate::back::place(&buffer));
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
        assert_eq!(new.identity.route, repointed.identity.route);
        assert_eq!(new.label, repointed.label);
        assert_ne!(new.identity, repointed.identity);
        assert_ne!(overflow_key(&[new]), overflow_key(&[repointed]));
        feed.ships.get_mut(id).unwrap().detail_stale = true;
        assert!(choices(&ship::of(&feed, id).unwrap(), "example", &buffer).is_empty());
    }

    #[test]
    fn activation_rejects_an_offered_checkout_after_the_live_ref_changes() {
        let mut feed = snapshot();
        let id = "aurora-lark";
        feed.overview.as_mut().unwrap().gateway = Some(
            serde_json::from_value(serde_json::json!({
                "features": [{"key":"api.crewDiffs", "enabled":true}]
            }))
            .unwrap(),
        );
        feed.ships.get_mut(id).unwrap().crew_members[0].contexts =
            serde_json::from_value(serde_json::json!([
                {"project":"portal","git":{"branch":"feature/old"}}
            ]))
            .unwrap();
        let buffer = crate::fixtures::channel("#example-ship");
        let items = choices(&ship::of(&feed, id).unwrap(), "example", &buffer);
        let offered = &items[0].identity;
        assert!(matches!(
            offered.activation(Some(&feed)),
            DashboardEvent::Navigate(_)
        ));
        feed.ships.get_mut(id).unwrap().crew_members[0].contexts[0]
            .git
            .as_mut()
            .unwrap()
            .branch = Some("feature/new".into());
        assert!(matches!(
            offered.activation(Some(&feed)),
            DashboardEvent::Toast(_)
        ));
    }
}
