mod notifications;
mod refresh;
mod replies;
mod ui;

use serde_json::json;
use subspace_api_client::channel_status::ChannelStatus;
use subspace_framework::dashboard::avatar::FleetUniverse;

use super::{Coverage, Feed, coverage, route};
use crate::conversation::briefings::{attention, byline};
use crate::fleet::{Roster, tests::aurora};

#[test]
fn refusal_evicts_only_that_fleet_before_the_next_response() {
    use super::Error;

    let mut feed = Feed::default();
    let records = || Ok(vec![fixture(None)]);
    feed.apply([("first".into(), records()), ("pending".into(), records())].into());
    assert!(!feed.evict_refused("first", &Error::Network));
    assert!(feed.evict_refused("first", &Error::Forbidden));
    assert!(!feed.items.contains_key("first"));
    assert!(!feed.confirmed.contains_key("first"));
    assert!(feed.items.contains_key("pending"));
}

#[test]
fn refreshing_a_catalogue_does_not_repeat_alerts_or_revive_expired_data() {
    use super::{Error, Instant, MAX_OFFLINE, Scope};
    let mut feed = Feed::default();
    let mut scope = Scope {
        account: Some(1),
        actor: "alice".into(),
        selection: "first".into(),
        revision: 1,
        fleets: vec!["fleet".into()],
    };
    feed.rebind(Some(scope.clone()));
    let record = fixture(None);
    let request = record.actions[0].clone();
    assert!(feed.apply([("fleet".into(), Ok(vec![record]))].into()));
    feed.read_all();
    assert!(!feed.record_delivery());
    let initial = scope.clone();
    scope.revision += 1;
    assert!(initial.same_reader_and_fleets(&scope));
    feed.rebind(Some(scope.clone()));
    assert!(!feed.unread("fleet", &request));
    assert!(!feed.record_delivery());
    assert_eq!(feed.actions().len(), 1);
    let stamp = feed.confirmed["fleet"];
    assert!(feed.apply([("fleet".into(), Err(Error::Network))].into()));
    assert!(!feed.expire(stamp));
    assert!(feed.expire(stamp + MAX_OFFLINE));
    assert!(feed.actions().is_empty());
    scope.actor = "bob".into();
    assert!(!initial.same_reader_and_fleets(&scope));
    feed.rebind(Some(scope));
    assert!(feed.unread("fleet", &request));
    assert!(feed.receipts.is_empty());
    assert!(!feed.expire(Instant::now()));
}

#[test]
fn keep_only_same_reader_data_on_transient_failures() {
    use subspace_api_client::Error;
    let base = super::Items::from([("fleet".into(), vec![fixture(None)])]);
    let update = |error| super::refresh(&base, [("fleet".into(), Err(error))].into());
    let offline = update(Error::Network);
    assert_eq!(offline["fleet"][0].freshness, "current");
    assert_eq!(offline["fleet"][0].current, base["fleet"][0].current);
    for failure in [
        Error::SignInNeeded,
        Error::Forbidden,
        Error::NotFound,
        Error::Unsupported,
        Error::InvalidResponse,
    ] {
        assert!(update(failure).is_empty());
    }
}

fn fixture(ship: Option<&str>) -> ChannelStatus {
    serde_json::from_value(json!({
        "shipId":ship,"enabled":true,"freshness":"current",
        "current":{"revision":3,"author":"Lark","updatedAt":"2026-01-01T10:00:00Z",
            "headline":"Checks passed","body":"","nextStep":"Review the release","phase":"ready","generated":true},
        "actions":[{"id":"a","kind":"decision","reference":"D-00001-DEMO",
            "createdAt":"2026-01-01T10:00:00Z","title":"Review","urgent":false}]
    })).unwrap()
}

#[test]
fn managed_routes_use_ids_and_leave_transcripts_alone() {
    let fleet = aurora();
    let roster = Roster::for_catalogue(&[(&fleet, "")], true);
    let starbase = route(&roster, "#aurora-starbase").unwrap();
    let ship = route(&roster, "#aurora-lark").unwrap();
    assert_eq!(starbase.fleet, "fleet-aurora");
    assert_eq!(starbase.ship, None);
    assert_eq!(ship.ship.as_deref(), Some("ship-Lark"));
    for channel in ["#aurora-command", "#aurora-audit", "#lark"] {
        assert!(route(&roster, channel).is_none());
    }
    let mut feed = Feed::default();
    let mut disabled = fixture(None);
    disabled.enabled = false;
    disabled.actions.clear();
    feed.items.insert(
        starbase.fleet.clone(),
        vec![disabled, fixture(Some("ship-Lark"))],
    );
    assert!(feed.item(&starbase).is_none());
    assert!(feed.item(&ship).is_some());
}

#[test]
fn requests_before_the_first_briefing_stay_visible_and_count_once() {
    let roster = Roster::for_catalogue(&[(&aurora(), "")], true);
    let ship = route(&roster, "#aurora-lark").unwrap();
    let mut pending = fixture(ship.ship.as_deref());
    pending.enabled = false;
    pending.current = None;
    pending.freshness = "empty".into();
    let mut base = pending.clone();
    base.ship_id = None;
    let mut feed = Feed::default();
    feed.apply([(ship.fleet.clone(), Ok(vec![pending, base]))].into());
    let page = feed.item(&ship).unwrap();
    assert_eq!(coverage(true, page), Coverage::Empty);
    assert_eq!(feed.actions().len(), 1);
    assert!(feed.enabled[&ship.fleet].is_empty());
}

#[test]
fn shared_actions_are_one_request_and_escalation_is_unread_again() {
    let mut feed = Feed::default();
    let mut starbase = fixture(None);
    let mut urgent = starbase.actions[0].clone();
    urgent.id = "b".into();
    urgent.urgent = true;
    starbase.actions.push(urgent);
    feed.items
        .insert("aurora".into(), vec![starbase, fixture(Some("lark"))]);
    assert_eq!(
        feed.actions()
            .into_iter()
            .map(|(_, a)| a.id.as_str())
            .collect::<Vec<_>>(),
        ["b", "a"]
    );
    feed.read_all();
    let mut item = feed.actions()[1].1.clone();
    assert!(!feed.unread("aurora", &item));
    assert!(feed.unread("elsewhere", &item));
    item.urgent = true;
    assert!(feed.unread("aurora", &item));
    feed.read("aurora", &item);
    assert!(!feed.unread("aurora", &item));
}

#[test]
fn only_complete_coverage_can_say_nothing_is_needed() {
    let mut status = fixture(None);
    assert_eq!(coverage(false, &status), Coverage::Unverified);
    assert_eq!(coverage(true, &status), Coverage::Unconfirmed);
    status.confirmed = true;
    assert_eq!(coverage(true, &status), Coverage::Unconfirmed);
    status.current.as_mut().unwrap().generated = false;
    assert_eq!(coverage(true, &status), Coverage::Current);
    status.current.as_mut().unwrap().author = " ".into();
    assert_eq!(coverage(true, &status), Coverage::Unconfirmed);
    status.current.as_mut().unwrap().phase = "unavailable".into();
    assert_eq!(coverage(true, &status), Coverage::Unverified);
    status.current = None;
    assert_eq!(coverage(true, &status), Coverage::Empty);
    let clear = Some("Nothing needed from you");
    assert_ne!(attention(Coverage::Unconfirmed, 0), clear);
    let mut legacy = fixture(None);
    legacy.current.as_mut().unwrap().generated = false;
    assert_eq!(coverage(true, &legacy), Coverage::Unconfirmed);
    assert_eq!(attention(Coverage::Current, 0), clear);
    assert_eq!(attention(Coverage::Current, 1), None);
    let mut status = fixture(None);
    for freshness in ["stale", "unverified", "empty", "unknown"] {
        status.freshness = freshness.into();
        let state = coverage(true, &status);
        assert_ne!(attention(state, 0), clear);
        assert!(attention(state, 1).is_some());
    }
}

#[test]
fn routine_changes_are_quiet_until_verification_fails_or_coverage_expires() {
    for ship in [None, Some("lark")] {
        let mut status = fixture(ship);
        status.current.as_mut().unwrap().generated = ship.is_none();
        for freshness in ["current", "pending"] {
            status.freshness = freshness.into();
            for count in [0, 1, 2] {
                assert_eq!(attention(coverage(true, &status), count), None);
            }
        }
        let failed = Some("Status unverified");
        assert_eq!(attention(coverage(false, &status), 1), failed);
        for current in [status.current.take(), None] {
            status.current = current;
            status.freshness = "unverified".into();
            assert_eq!(attention(coverage(true, &status), 0), failed);
            status.freshness = "stale".into();
            assert_eq!(
                attention(coverage(true, &status), 1),
                Some("Status overdue")
            );
        }
    }
}

#[test]
fn current_and_history_credit_both_roles_in_every_universe() {
    let item = fixture(None).current.unwrap();
    for (mode, leader, owner) in [
        (FleetUniverse::Space, "rear admiral", "captain"),
        (FleetUniverse::Movies, "director", "actor"),
        (FleetUniverse::Business, "head of engineering", "tech lead"),
    ] {
        for (ship, label) in [(true, owner), (false, leader)] {
            let text = byline(&item, ship, mode);
            assert!(text.contains(label), "{text}");
            assert!(text.contains("Revision 3 · Generated"));
        }
    }
}

#[test]
fn older_pages_survive_network_errors_but_never_refusals_or_a_changed_head() {
    use super::{Error, history_page};
    let mut first = fixture(None);
    first.next_before = Some(2);
    first.history = vec![first.current.clone().unwrap()];
    let previous = Some(first.clone());
    assert_eq!(
        history_page(Err(Error::Network), previous.clone()),
        previous
    );
    assert_eq!(
        history_page(Err(Error::UnexpectedStatus(403)), previous.clone()),
        None
    );
    let mut next = first.clone();
    next.next_before = None;
    let combined = history_page(Ok(next.clone()), previous.clone()).unwrap();
    assert_eq!(combined.history.len(), 2);
    assert_eq!(combined.next_before, None);
    next.current = None;
    assert_eq!(history_page(Ok(next), previous), None);
    first.enabled = false;
    assert_eq!(history_page(Ok(first.clone()), None), Some(first.clone()));
    first.actions.clear();
    assert_eq!(history_page(Ok(first), None), None);
}

#[test]
fn decision_resolution_keeps_the_independent_merge_visible() {
    use crate::{hub::attention::reference, markup::Ref};
    let mut feed = Feed::default();
    let mut ship = fixture(Some("s-lark"));
    ship.confirmed = true;
    ship.current.as_mut().unwrap().generated = false;
    let mut pr = ship.actions[0].clone();
    pr.id = "b".into();
    pr.ship_id = ship.ship_id.clone();
    pr.kind = "merge".into();
    pr.reference = "demo/map#86".into();
    pr.title = "Merge the fix".into();
    ship.actions.push(pr.clone());
    let update = |s: &ChannelStatus| {
        let mut base = fixture(None);
        base.actions.clone_from(&s.actions);
        [("fleet".into(), Ok(vec![base, s.clone()]))].into()
    };
    assert!(feed.apply(update(&ship)));
    assert_eq!(feed.actions().len(), 2);
    ship.actions.remove(0);
    assert!(feed.apply(update(&ship)));
    assert_eq!(feed.actions(), [("fleet", &pr)]);
    assert!(matches!(reference(&pr),Some(Ref::PullRequest(p)) if p.key=="demo/map#86"));
    assert_eq!(attention(coverage(true, &ship), ship.actions.len()), None);
    ship.actions.clear();
    assert!(feed.apply(update(&ship)));
    assert!(feed.actions().is_empty());
    assert_eq!(
        attention(coverage(true, &ship), 0),
        Some("Nothing needed from you")
    );
    assert!(!feed.apply(update(&ship)));
}

#[test]
fn manual_requests_use_their_real_source_and_never_arbitrary_urls() {
    use crate::{hub::attention::reference, markup::Ref};
    let mut a = fixture(None).actions.remove(0);
    for kind in ["approval", "question"] {
        a.kind = kind.into();
        a.reference = "DEMO-4".into();
        assert_eq!(reference(&a), Some(Ref::Issue("DEMO-4".into())));
        a.reference = "channel".into();
        assert_eq!(reference(&a), None);
    }
    a.kind = "review".into();
    a.reference = "demo/map#7".into();
    assert!(matches!(reference(&a), Some(Ref::PullRequest(_))));
    a.reference = "https://invalid.example".into();
    assert_eq!(reference(&a), None);
}
