//! Exercise the real board over the loopback initiative fixture.
use super::{FleetUniverse, fixture};
use crate::hub::briefings::Scope;

#[gpui_kit::test]
fn managed_copies_stay_quiet_during_incomplete_coverage(cx: &mut gpui_kit::TestAppContext) {
    use crate::{
        fixtures::{channel, message},
        tests::initiatives::fleet::{ship, signed},
    };
    use subspace_client_irc::{DECISION_QUESTION_TAG, PROGRESS_TAG};
    let (_board, hub, cx) = ship(cx);
    let room = channel("#aurora-lark");
    hub.update(cx, |hub, cx| {
        assert_eq!(hub.visible.as_ref(), Some(&room));
        hub.briefings.scope = Scope::read(hub, cx);
        hub.briefings
            .apply([("aurora".into(), Ok(vec![fixture(Some("s-lark"))]))].into());
        cx.notify();
    });
    cx.run_until_parked();
    hub.update(cx, |hub, cx| {
        assert!(hub.visible.is_none());
        let mut line = signed(message(&room, "aurora-lark", "A decision", 7));
        line.client_tags
            .insert(DECISION_QUESTION_TAG.into(), "D-00002-DEMO".into());
        assert!(hub.silent_line(&line, cx));
        line.client_tags
            .insert(DECISION_QUESTION_TAG.into(), "D-00001-DEMO".into());
        assert!(hub.silent_line(&line, cx));
        let snapshot = fixture(Some("s-lark"));
        let update = |s| [("aurora".into(), Ok(vec![s]))].into();
        let mut unknown = snapshot.clone();
        unknown.freshness = "unknown".into();
        hub.briefings.apply(update(unknown));
        assert!(hub.silent_line(&line, cx));
        let mut unavailable = snapshot.clone();
        unavailable.current.as_mut().unwrap().phase = "unavailable".into();
        hub.briefings.apply(update(unavailable));
        assert!(hub.silent_line(&line, cx));
        hub.briefings.apply(update(snapshot.clone()));
        hub.briefings
            .apply([("aurora".into(), Err(subspace_api_client::Error::Network))].into());
        assert!(hub.silent_line(&line, cx));
        hub.briefings.apply(update(snapshot));
        assert!(hub.silent_line(&line, cx));
        line.highlight = true;
        assert!(hub.silent_line(&line, cx));
        line.client_tags.clear();
        line.client_tags
            .insert(PROGRESS_TAG.into(), "working".into());
        assert!(hub.silent_line(&line, cx));
        line.highlight = false;
        line.reply_to = Some("message".into());
        assert!(hub.silent_line(&line, cx));
        hub.briefings
            .apply([("aurora".into(), Ok(Vec::new()))].into());
        assert!(!hub.silent_line(&line, cx));
        cx.notify();
    });
    cx.run_until_parked();
    hub.read_with(cx, |hub, _| assert_eq!(hub.visible.as_ref(), Some(&room)));
}

#[gpui_kit::test]
fn announced_statuses_are_read_by_age_only_while_channels_shows(cx: &mut gpui_kit::TestAppContext) {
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
fn a_reply_asked_for_before_an_access_change_is_not_shown(cx: &mut gpui_kit::TestAppContext) {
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
fn command_progress_follows_fleet_activation(cx: &mut gpui_kit::TestAppContext) {
    use crate::{
        fixtures::{channel, message},
        tests::initiatives::fleet::{ship, signed},
    };
    use subspace_client_irc::PROGRESS_TAG;
    let (_board, hub, cx) = ship(cx);
    let room = channel("#aurora-command");
    let progress = |nick| {
        let mut line = signed(message(&room, nick, "Work changed", 8));
        line.client_tags
            .insert(PROGRESS_TAG.into(), "working".into());
        line
    };
    let captain = progress("aurora-lark");
    let admiral = progress("aurora-admiral");
    hub.update(cx, |hub, cx| {
        hub.briefings.scope = Scope::read(hub, cx);
        let mut lark = fixture(Some("s-lark"));
        let mut base = fixture(None);
        let update = |items| [("aurora".into(), Ok(items))].into();
        hub.briefings.apply(update(vec![base.clone()]));
        assert!(hub.silent_line(&admiral, cx));
        assert!(hub.silent_line(&captain, cx));

        lark.freshness = "unverified".into();
        hub.briefings
            .apply(update(vec![base.clone(), lark.clone()]));
        assert!(hub.silent_line(&captain, cx));

        lark.freshness = "current".into();
        base.enabled = false;
        hub.briefings.apply(update(vec![base, lark]));
        assert!(hub.silent_line(&captain, cx));
        assert!(hub.silent_line(&admiral, cx));
    });
}

#[gpui_kit::test]
fn status_opens_without_inspector_and_ask_is_explicit(cx: &mut gpui_kit::TestAppContext) {
    use crate::{
        fixtures::channel,
        tests::{initiatives::fleet::ship, tooltip_text},
        view,
    };
    use gpui_kit::test::TestWindowExt as _;
    let (board, hub, cx) = ship(cx);
    cx.simulate_resize(gpui_kit::size(gpui_kit::px(1280.), gpui_kit::px(840.)));
    hub.update(cx, |hub, cx| {
        hub.briefings.scope = Scope::read(hub, cx);
        assert!(hub.briefings.scope.is_some());
        let mut ship = fixture(Some("s-lark"));
        ship.actions = (1..=5)
            .map(|i| subspace_api_client::channel_status::Action {
                id: format!("request-{i}"),
                title: format!("Answer {i}"),
                urgent: i == 5,
                ..ship.actions[0].clone()
            })
            .collect();
        hub.briefings
            .items
            .insert("aurora".into(), vec![ship, fixture(None)]);
        cx.notify();
    });
    let front = board.read_with(cx, |board, _| {
        board.dock.open[&channel("#aurora-lark")].entity.clone()
    });
    for (mode, role) in [
        (FleetUniverse::Space, "captain"),
        (FleetUniverse::Movies, "actor"),
        (FleetUniverse::Business, "tech lead"),
    ] {
        cx.update(|window, cx| {
            mode.apply(cx);
            window.refresh();
        });
        cx.run_until_parked();
        cx.update(|window, cx| window.render_frame(cx));
        board.read_with(cx, |board, cx| {
            assert!(view::reading_status(board, cx));
            assert!(!view::inspector_open(board, cx));
        });
        let text = tooltip_text("channel-status", cx);
        cx.update(|window, _| {
            let rows = [
                "brief-open-request-5",
                "brief-open-request-1",
                "brief-open-request-2",
                "brief-open-request-3",
                "brief-open-request-4",
                "brief-ask",
            ]
            .map(|id| {
                let button = window.find(id);
                assert!(button.visible(), "{id}");
                button.bounds().origin.y
            });
            assert!(rows.windows(2).all(|pair| pair[0] < pair[1]));
        });
        assert!(text.contains("Review the release"), "{text}");
        assert!(text.contains(role), "{text}");
        assert!(!text.contains("Morning, Lark."), "{text}");
    }
    let before = hub.read_with(cx, |hub, _| hub.sent().len());
    cx.update(|window, cx| window.click("brief-ask", cx));
    cx.run_until_parked();
    front.read_with(cx, |front, cx| {
        assert!(!front.reading_status(cx));
        assert_eq!(
            front.composer().read(cx).text(cx),
            "/ask Regarding status revision 3, "
        );
    });
    assert_eq!(hub.read_with(cx, |hub, _| hub.sent().len()), before);
    reconnect(&hub, cx);
    front.read_with(cx, |front, cx| {
        assert!(front.reading_status(cx));
        assert_eq!(
            front.composer().read(cx).text(cx),
            "/ask Regarding status revision 3, "
        );
    });
}

fn reconnect(hub: &gpui_kit::Entity<crate::hub::Hub>, cx: &mut gpui_kit::VisualTestContext) {
    use subspace_client_irc::{ConnectionStatus, Event};
    for status in [
        ConnectionStatus::Disconnected,
        ConnectionStatus::Connected {
            nick: "subspace".into(),
        },
    ] {
        crate::tests::inject(
            hub,
            vec![Event::Status {
                network: crate::fixtures::network_id(),
                status,
            }],
            cx,
        );
    }
}

#[gpui_kit::test]
fn mention_opens_messages_instead_of_the_default_status(cx: &mut gpui_kit::TestAppContext) {
    use crate::{fixtures::channel, tests::initiatives::fleet::ship, view};
    let (board, hub, cx) = ship(cx);
    let room = channel("#aurora-lark");
    hub.update(cx, |hub, cx| {
        hub.briefings.scope = Scope::read(hub, cx);
        hub.briefings
            .apply([("aurora".into(), Ok(vec![fixture(Some("s-lark"))]))].into());
        cx.notify();
    });
    cx.run_until_parked();
    board.update(cx, |board, cx| {
        assert!(view::reading_status(board, cx));
        view::show_notified(board, &room, cx);
    });
    cx.run_until_parked();
    board.read_with(cx, |board, cx| assert!(!view::reading_status(board, cx)));
}

#[gpui_kit::test]
fn messages_are_available_before_the_first_status_arrives(cx: &mut gpui_kit::TestAppContext) {
    use crate::{fixtures::channel, tests::initiatives::fleet::ship, view};
    use gpui_kit::test::TestWindowExt as _;
    let (board, hub, cx) = ship(cx);
    cx.simulate_resize(gpui_kit::size(gpui_kit::px(1280.), gpui_kit::px(840.)));
    hub.update(cx, |hub, cx| {
        hub.briefings.scope = Scope::read(hub, cx);
        hub.briefings.fetch = Some(cx.spawn(async |_, _| std::future::pending::<()>().await));
        cx.notify();
    });
    cx.run_until_parked();
    cx.update(|window, cx| window.render_frame(cx));
    board.read_with(cx, |board, cx| assert!(view::reading_status(board, cx)));
    cx.update(|window, cx| window.click("brief-loading-messages", cx));
    cx.run_until_parked();
    let front = board.read_with(cx, |board, _| {
        board.dock.open[&channel("#aurora-lark")].entity.clone()
    });
    front.read_with(cx, |front, cx| assert!(!front.reading_status(cx)));
    hub.update(cx, |hub, cx| {
        hub.briefings.fetch = None;
        hub.briefings
            .apply([("aurora".into(), Ok(vec![fixture(Some("s-lark"))]))].into());
        cx.notify();
    });
    cx.run_until_parked();
    front.read_with(cx, |front, cx| assert!(!front.reading_status(cx)));
}

#[gpui_kit::test]
fn returning_to_status_requests_fresh_actions_without_sending_a_message(
    cx: &mut gpui_kit::TestAppContext,
) {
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

#[gpui_kit::test]
fn shared_question_targets_the_origin_and_preserves_a_draft(cx: &mut gpui_kit::TestAppContext) {
    use crate::{fixtures::channel, hub::attention, tests::initiatives::fleet::ship};
    let (board, hub, cx) = ship(cx);
    let room = channel("#aurora-lark");
    let front = board.read_with(cx, |b, _| b.dock.open[&room].entity.clone());
    let before = hub.read_with(cx, |h, _| h.sent().len());
    for id in ["first", "second"] {
        hub.update(cx, |h, cx| {
            h.briefings.scope = Scope::read(h, cx);
            let mut base = fixture(None);
            let question = &mut base.actions[0];
            question.id = id.into();
            question.title = format!("Confirm the {id} change");
            question.reference = "channel".into();
            question.kind = "question".into();
            question.ship_id = Some("s-lark".into());
            h.briefings
                .apply([("aurora".into(), Ok(vec![base]))].into());
            cx.notify();
        });
        cx.run_until_parked();
        board.update(cx, |b, cx| {
            let request = attention::requests(b, cx, true, false).pop().unwrap();
            assert!(request.unread);
            request.open(b, cx);
        });
        cx.run_until_parked();
        front.read_with(cx, |front, cx| {
            assert_eq!(
                front.composer().read(cx).text(cx),
                "/ask Regarding “Confirm the first change”, "
            );
        });
        board.read_with(cx, |b, cx| {
            let open = attention::requests(b, cx, true, false);
            assert_eq!(open.len(), 1);
            assert!(!open[0].unread);
        });
    }
    assert_eq!(hub.read_with(cx, |h, _| h.sent().len()), before);
}
