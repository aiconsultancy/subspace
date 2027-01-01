//! When the open board reads the statuses again, and which answers it keeps.
use gpui_kit::{Context, TestAppContext};
use subspace_framework::client_test_support::Mock;

use super::fixture;
use crate::hub::Hub;
use crate::hub::briefings::{Error, Feed, Scope};

#[gpui_kit::test]
fn announced_statuses_are_read_by_age_only_while_channels_shows(cx: &mut TestAppContext) {
    use std::time::{Duration, Instant};
    use subspace_api_client::channel_status::ChannelUpdate;
    use subspace_framework::dashboard::Dashboard as _;

    let (board, hub, cx) = crate::tests::initiatives::fleet::ship(cx);
    let now = Instant::now();
    let (soon, later) = (now + Duration::from_secs(5), now + Duration::from_secs(500));
    hub.update(cx, |hub, cx| {
        let fleets = ["aurora".to_owned()];
        hub.briefings.scope = Scope::read(hub, cx);
        assert_eq!(hub.briefings.due(now), fleets);
        hub.briefings
            .apply([("aurora".into(), Ok(vec![fixture(None)]))].into());
        hub.briefings.hear(ChannelUpdate::Announcing, now);
        hub.briefings.pace.operated = Some(fleets.clone().into());
        hub.briefings.pace.begin(&fleets);
        assert!(hub.briefings.due(soon).is_empty());
        assert_eq!(hub.briefings.due(later), fleets);
    });
    let soon_due = |cx: &mut gpui_kit::VisualTestContext| {
        cx.run_until_parked();
        hub.update(cx, |hub, _| {
            let due = hub.briefings.due(soon);
            hub.briefings.pace.begin(&due);
            due
        })
    };
    // The computer may have slept before the window came back to the front.
    cx.deactivate_window();
    assert!(soon_due(cx).is_empty());
    cx.update(|window, _| window.activate_window());
    assert_eq!(soon_due(cx), ["aurora"]);

    board.update_in(cx, |board, window, cx| board.deactivate(window, cx));
    hub.read_with(cx, |hub, _| assert!(hub.briefings.due(later).is_empty()));
    cx.deactivate_window();
    cx.update(|window, _| window.activate_window());
    assert!(soon_due(cx).is_empty(), "Channels is not in front");
    board.update_in(cx, |board, window, cx| board.activate(window, cx));
    hub.read_with(cx, |hub, _| assert_eq!(hub.briefings.due(soon), ["aurora"]));
}

#[gpui_kit::test]
fn a_reply_asked_for_before_an_access_change_is_not_shown(cx: &mut TestAppContext) {
    use std::time::{Duration, Instant};
    use subspace_api_client::channel_status::ChannelUpdate;

    let (_board, hub, cx) = crate::tests::initiatives::fleet::ship(cx);
    hub.update(cx, |hub, cx| {
        hub.briefings.scope = Scope::read(hub, cx);
        hub.briefings.fetch = Some(cx.spawn(async move |this, cx| {
            let reply = cx.background_executor().timer(Duration::from_secs(1));
            reply.await;
            _ = this.update(cx, |hub, _| {
                hub.briefings
                    .apply([("aurora".into(), Ok(vec![fixture(None)]))].into())
            });
        }));
        hub.briefings
            .hear(ChannelUpdate::AccessChanged, Instant::now());
    });
    cx.executor().advance_clock(Duration::from_secs(2));
    cx.run_until_parked();
    hub.read_with(cx, |hub, _| assert!(hub.briefings.actions().is_empty()));
}

#[gpui_kit::test]
fn returning_to_status_requests_fresh_actions_without_sending_a_message(cx: &mut TestAppContext) {
    use crate::{fixtures::channel, tests::initiatives::fleet::ship};
    use std::time::{Duration, Instant};
    let (board, hub, cx) = ship(cx);
    let front = board.read_with(cx, |b, _| {
        b.dock.open[&channel("#aurora-lark")].entity.clone()
    });
    let soon = Instant::now() + Duration::from_secs(5);
    let before = hub.update(cx, |h, cx| {
        h.briefings.scope = Scope::read(h, cx);
        h.briefings
            .apply([("aurora".into(), Ok(vec![fixture(Some("s-lark"))]))].into());
        h.briefings.pace.begin(&["aurora".into()]);
        assert!(h.briefings.due(soon).is_empty());
        h.sent().len()
    });
    front.update(cx, |view, cx| {
        view.show_messages(cx);
        view.focus_changed(true, true, cx);
        assert!(view.reading_status(cx));
    });
    hub.read_with(cx, |h, _| {
        assert_eq!(h.briefings.due(soon), ["aurora"]);
        assert_eq!(h.sent().len(), before);
    });
}

fn three_fleets() -> Scope {
    Scope {
        account: Some(1),
        actor: "alice".into(),
        selection: "first".into(),
        revision: 1,
        fleets: ["aurora", "borealis", "corona"].map(String::from).into(),
    }
}

#[test]
fn a_sign_in_that_ended_hides_every_fleet_and_no_access_to_one_hides_that_one() {
    use std::time::{Duration, Instant};
    use subspace_api_client::channel_status::ChannelUpdate;

    let fleets = three_fleets().fleets;
    let mut feed = Feed::default();
    feed.rebind(Some(three_fleets()));
    feed.hear(ChannelUpdate::Announcing, Instant::now());
    feed.pace.operated = Some(fleets.iter().cloned().collect());
    let read = |feed: &mut Feed, refusal: Option<Error>| {
        let reads = fleets.iter().map(|fleet| match refusal {
            Some(error) if fleet == "borealis" => (fleet.clone(), Err(error)),
            _ => (fleet.clone(), Ok(vec![fixture(None)])),
        });
        feed.apply(reads.collect());
    };
    // The fleets shown, and those due soon and after a turn of the clock.
    let state = |feed: &mut Feed| {
        feed.pace.begin(&fleets);
        let due = |after| feed.due(Instant::now() + Duration::from_secs(after)).len();
        [feed.items.len(), due(5), due(20)]
    };
    for error in [Error::Forbidden, Error::NotFound] {
        read(&mut feed, None);
        assert_eq!(state(&mut feed), [3, 0, 0]);
        read(&mut feed, Some(error));
        assert_eq!(state(&mut feed), [2, 0, 1]);
    }
    assert!(feed.sign_in_ended(Instant::now()));
    assert_eq!(state(&mut feed), [0, 0, 3]);
    assert!(!feed.sign_in_ended(Instant::now()), "nothing new to show");
    read(&mut feed, None);
    assert_eq!(state(&mut feed), [3, 0, 0]);
}

/// An API with two fleets in one initiative. `answer` has the other answers.
fn two_fleets(
    answer: impl Fn(&str) -> (u16, String) + Send + Sync + 'static,
) -> (Mock, subspace_api_client::Client) {
    let mock = Mock::new(move |request| match request.path.as_str() {
        "/api/v1/me/initiatives" => (
            200,
            r#"{"items":[{"id":"initiative-aurora","name":"Fallow Reach","channels":"",
                "effectiveFleetIds":["aurora","borealis"]}]}"#
                .into(),
        ),
        "/api/v1/fleets/aurora" => (200, r#"{"id":"aurora","name":"Aurora"}"#.into()),
        "/api/v1/fleets/borealis" => (200, r#"{"id":"borealis","name":"Borealis"}"#.into()),
        path => answer(path),
    });
    let api = format!("{}/api", mock.base_url());
    let client = subspace_api_client::Client::loopback(&api, None).unwrap();
    (mock, client)
}

/// Shows both fleets, each with one request, as just read.
fn show(hub: &mut Hub, client: &subspace_api_client::Client, cx: &mut Context<Hub>) {
    let initiatives = client.member_initiatives();
    hub.initiatives.catalog.clone().update(cx, |catalog, cx| {
        catalog.set_memberships_for_test(Some("fixture-user".into()), initiatives, cx)
    });
    hub.briefings.rebind(Scope::read(hub, cx));
    let read = |fleet: &str| (fleet.to_owned(), Ok(vec![fixture(None)]));
    hub.briefings.apply(["aurora", "borealis"].map(read).into());
}

#[gpui_kit::test]
fn a_refused_sign_in_clears_the_screen_and_a_refused_fleet_leaves_the_other(
    cx: &mut TestAppContext,
) {
    use crate::hub::briefings::polling::poll;

    let (_board, hub, cx) = crate::tests::initiatives::fleet::ship(cx);
    for (status, shown) in [(404, 1), (401, 0)] {
        let (_mock, client) = two_fleets(move |path| {
            let refused = path.contains("borealis");
            (if refused { status } else { 503 }, String::new())
        });
        hub.update(cx, |hub, cx| {
            show(hub, &client, cx);
            hub.briefings.checked.clear();
            poll(hub, || Ok(client), cx);
            assert!(hub.briefings.fetch.is_some());
        });
        cx.run_until_parked();
        let items = hub.read_with(cx, |hub, _| hub.briefings.items.len());
        assert_eq!(items, shown, "after {status}");
    }
}

#[gpui_kit::test]
fn a_stream_that_resumes_reads_only_the_fleet_whose_stopped_officer_announced_nothing(
    cx: &mut TestAppContext,
) {
    use crate::hub::briefings::polling::hear;
    use std::time::{Duration, Instant};
    use subspace_api_client::channel_status::ChannelUpdate;

    const COUNTS: &str = "/api/v1/me/channel-request-counts";
    let (_board, hub, cx) = crate::tests::initiatives::fleet::ship(cx);
    // The officer of Borealis has stopped. The tracker has a request for the
    // person since, then none, and then the API cannot say.
    for (status, requests, read) in [
        (200, 2, &["borealis"][..]),
        (200, 1, &[]),
        (503, 0, &["aurora", "borealis"]),
    ] {
        let (mock, client) = two_fleets(move |path| {
            assert_eq!(path, COUNTS);
            let counts = serde_json::json!({"items":[
                {"fleetId":"aurora","count":1},{"fleetId":"borealis","count":requests}]});
            (status, counts.to_string())
        });
        hub.update(cx, |hub, cx| {
            show(hub, &client, cx);
            let mut stopped = fixture(None);
            stopped.freshness = "unverified".into();
            let stopped = ("borealis".into(), Ok(vec![stopped]));
            hub.briefings.apply([stopped].into());
            hub.briefings.pace.operated = Some(["aurora", "borealis"].map(String::from).into());
            for update in [ChannelUpdate::Lost, ChannelUpdate::Resumed] {
                hear(hub, &client, update, cx);
            }
        });
        cx.run_until_parked();
        let soon = Instant::now() + Duration::from_secs(5);
        let due = hub.read_with(cx, |hub, _| hub.briefings.due(soon));
        assert_eq!(due, read, "{status} with {requests}");
        let asked = mock.requests();
        let counts = asked.iter().filter(|request| request.path == COUNTS);
        assert_eq!(counts.count(), 1, "one call for all fleets");
    }
}

#[gpui_kit::test]
fn whoever_only_observes_is_asked_about_once_and_again_only_after_a_failure(
    cx: &mut TestAppContext,
) {
    use crate::hub::briefings::polling::hear;
    use subspace_api_client::channel_status::ChannelUpdate;

    const FLEETS: &str = "/api/v1/me/fleets";
    let (_board, hub, cx) = crate::tests::initiatives::fleet::ship(cx);
    for (status, asked) in [(200, 1), (503, 2)] {
        let (mock, client) = two_fleets(move |path| match path {
            FLEETS => (
                status,
                r#"{"items":[{"id":"aurora","role":"observer"}]}"#.into(),
            ),
            _ => (200, r#"{"items":[]}"#.into()),
        });
        for update in [
            ChannelUpdate::Announcing,
            ChannelUpdate::Lost,
            ChannelUpdate::Resumed,
        ] {
            hub.update(cx, |hub, cx| hear(hub, &client, update, cx));
            cx.run_until_parked();
        }
        let requests = mock.requests();
        let roles = requests.iter().filter(|request| request.path == FLEETS);
        assert_eq!(roles.count(), asked, "{status}");
    }
}
