//! When the open board reads the statuses again, and which answers it keeps.
use gpui_kit::TestAppContext;

use super::fixture;
use crate::hub::briefings::Scope;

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
        hub.briefings.pace.operated = fleets.clone().into();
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
