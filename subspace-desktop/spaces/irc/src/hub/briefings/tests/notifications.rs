use crate::fixtures::{channel, message};
use crate::hub::audit;
use crate::tests::{
    initiatives::fleet::{ship, signed},
    inject,
};
use subspace_client_irc::{Event, PROGRESS_TAG};
fn line(id: usize) -> subspace_client_irc::Line {
    let mut line = signed(message(
        &channel("#aurora-lark"),
        "aurora-lark",
        "@subspace update",
        7,
    ));
    line.id = Some(format!("progress-{id}"));
    line.highlight = true;
    line
}
use super::fixture;
use crate::hub::briefings::Scope;

fn confirmed() -> subspace_api_client::channel_status::ChannelStatus {
    let mut current = fixture(Some("s-lark"));
    current.confirmed = true;
    let briefing = current.current.as_mut().unwrap();
    briefing.generated = false;
    briefing.updated_at = "2026-11-13T09:10:00Z".into();
    current
}

#[gpui_kit::test]
fn one_request_survives_five_hundred_officer_mentions(cx: &mut gpui_kit::TestAppContext) {
    let (_board, hub, cx) = ship(cx);
    let room = channel("#aurora-lark");
    let update = |s| [("aurora".into(), Ok(vec![s, fixture(None)]))].into();
    hub.update(cx, |h, cx| {
        h.briefings.scope = Scope::read(h, cx);
        h.briefings.apply(update(fixture(Some("s-lark"))));
        cx.notify();
    });
    cx.run_until_parked();
    inject(&hub, vec![Event::Line(line(0))], cx);
    hub.update(cx, |h, cx| {
        assert_eq!(h.channel_attention(&room, cx), Some((1, false)));
        h.briefings.apply(update(confirmed()));
        assert_eq!(h.channel_attention(&room, cx), Some((1, false)));
        cx.notify();
    });
    let progress = (1..=500)
        .map(|i| {
            let mut entry = line(i);
            entry.time = crate::fixtures::at(11);
            entry
                .client_tags
                .insert(PROGRESS_TAG.into(), "working".into());
            Event::Line(entry)
        })
        .collect();
    inject(&hub, progress, cx);
    hub.read_with(cx, |h, cx| {
        assert_eq!(h.channel_attention(&room, cx), Some((1, false)));
        assert_eq!(audit::comms_unread(h, cx), (1, false));
        assert_eq!(audit::attention_count(h, cx), 1);
        let mut elsewhere = line(500);
        elsewhere.buffer = channel("#aurora-starbase");
        assert!(h.silent_line(&elsewhere, cx));
        let mut unsigned = line(500);
        unsigned.account = None;
        assert!(!h.silent_line(&unsigned, cx));
        let mut newer = line(501);
        newer.time = crate::fixtures::at(12);
        assert!(h.silent_line(&newer, cx));
        let mut human = line(502);
        human.from = Some("mira".into());
        human.account = human.from.clone();
        assert!(!h.silent_line(&human, cx));
        let mut reply = line(503);
        reply.reply_to = Some("direct".into());
        assert!(h.silent_line(&reply, cx));
    });
}

#[gpui_kit::test]
fn shared_actions_follow_one_reader_across_every_count(cx: &mut gpui_kit::TestAppContext) {
    let (_board, hub, cx) = ship(cx);
    let room = channel("#aurora-lark");
    let base = channel("#aurora-starbase");
    let command = channel("#aurora-command");
    hub.update(cx, |h, cx| {
        h.briefings.scope = Scope::read(h, cx);
        let mut local = confirmed();
        let mut shared = fixture(None);
        let mut second = shared.actions[0].clone();
        second.id = "b".into();
        shared.actions.push(second);
        let snapshot = |ship, fleet| [("aurora".into(), Ok(vec![ship, fleet]))].into();
        h.briefings.apply(snapshot(local.clone(), shared.clone()));
        let check = |h: &crate::hub::Hub, ship, total| {
            assert_eq!(h.channel_counts(&room, cx), Some((ship, 0)));
            assert_eq!(h.channel_counts(&base, cx), Some((total, 0)));
            assert_eq!(h.channel_counts(&command, cx), Some((0, 0)));
            assert_eq!(audit::comms_unread(h, cx), (total, false));
            assert_eq!(audit::attention_count(h, cx), total);
        };
        check(h, 1, 2);
        h.briefings.read("aurora", &local.actions[0]);
        check(h, 0, 1);
        assert_eq!(h.requests(cx).len(), 2);
        h.briefings.read_all();
        check(h, 0, 0);
        local.actions[0].urgent = true;
        h.briefings.apply(snapshot(local.clone(), shared.clone()));
        check(h, 1, 1);
        local.actions.clear();
        shared.actions.clear();
        h.briefings.apply(snapshot(local, shared));
        check(h, 0, 0);
    });
}

#[gpui_kit::test]
fn mixed_thread_only_counts_the_human_mention_and_direct_reply(cx: &mut gpui_kit::TestAppContext) {
    let (_board, hub, cx) = ship(cx);
    let room = channel("#aurora-lark");
    hub.update(cx, |h, cx| {
        h.briefings.scope = Scope::read(h, cx);
        let mut status = confirmed();
        status.actions.clear();
        h.briefings
            .apply([("aurora".into(), Ok(vec![status]))].into());
        cx.notify();
    });
    cx.run_until_parked();
    // Simulate out-of-order server clocks. The reply predates its parent.
    let mut own = message(&room, "subspace", "Any news?", 6);
    own.own = true;
    own.id = Some("own".into());
    let mut direct = signed(message(&room, "aurora-lark", "Yes", 5));
    direct.reply_to = own.id.clone();
    direct.id = Some("direct".into());
    let mut human = line(601);
    human.from = Some("mira".into());
    human.account = human.from.clone();
    human.reply_to = direct.id.clone();
    let mut routine = line(602);
    routine.reply_to = human.id.clone();
    routine.time = crate::fixtures::at(9);
    inject(&hub, vec![Event::Line(own)], cx);
    hub.read_with(cx, |h, cx| {
        assert!(!h.silent_line(&direct, cx));
        assert!(h.silent_line(&routine, cx));
    });
    inject(
        &hub,
        vec![
            Event::Line(direct),
            Event::Line(human),
            Event::Line(routine),
        ],
        cx,
    );
    hub.update(cx, |h, cx| {
        let rows = h.attention_rows(cx, true);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].author, "mira");
        assert_eq!(h.channel_counts(&room, cx), Some((2, 1)));
        assert_eq!(audit::attention_count(h, cx), 2);
        assert_eq!(audit::comms_unread(h, cx), (2, true));
        h.comms.read(Some(&rows[0].key));
        assert_eq!(h.channel_counts(&room, cx), Some((0, 0)));
        assert_eq!(audit::comms_unread(h, cx), (0, false));
        assert!(h.state.buffer(&room).unwrap().unread >= 3);
    });
}

#[gpui_kit::test]
fn desktop_restart_preserves_only_the_same_readers_receipts(cx: &mut gpui_kit::TestAppContext) {
    use crate::hub::briefings::Feed;
    let (_board, hub, cx) = ship(cx);
    hub.update(cx, |h, cx| {
        let scope = Scope::read(h, cx).unwrap();
        let mut action = confirmed().actions.remove(0);
        let mut before = Feed::default();
        before.rebind(Some(scope.clone()));
        before.read("aurora", &action);
        before.items.insert("aurora".into(), vec![confirmed()]);
        assert!(!before.record_delivery());
        before.save_receipts(cx);
        let mut after = Feed::default();
        after.rebind(Some(scope.clone()));
        after.restore_receipts(cx);
        assert!(!after.unread("aurora", &action));
        after.items.insert("aurora".into(), vec![confirmed()]);
        assert!(!after.record_delivery());
        action.urgent = true;
        assert!(after.unread("aurora", &action));
        action.urgent = false;
        after.rebind(Some(Scope {
            actor: "second".into(),
            ..scope
        }));
        after.restore_receipts(cx);
        assert!(after.unread("aurora", &action));
        assert!(after.receipts.is_empty());
    });
}

#[gpui_kit::test]
fn native_delivery_excludes_routine_lines_and_replays(cx: &mut gpui_kit::TestAppContext) {
    use crate::state::AttentionKind;
    let (_board, hub, cx) = ship(cx);
    hub.update(cx, |h, cx| {
        h.briefings.scope = Scope::read(h, cx);
        h.briefings
            .apply([("aurora".into(), Ok(vec![confirmed()]))].into());
        let now = crate::fixtures::at(12);
        let mut own = line(701);
        own.own = true;
        own.from = Some("subspace".into());
        own.account = own.from.clone();
        let mut answer = line(702);
        answer.reply_to = own.id.clone();
        answer.highlight = false;
        answer.text = "Yes".into();
        assert!(h.apply_event(Event::Line(own), now, cx).is_none());
        assert!(h.apply_event(Event::Line(line(703)), now, cx).is_none());
        let reply = h.apply_event(Event::Line(answer.clone()), now, cx).unwrap();
        assert_eq!(reply.kind, AttentionKind::Reply);
        assert!(h.apply_event(Event::Line(answer), now, cx).is_none());
        let mut human = line(704);
        human.account = None;
        assert!(h.apply_event(Event::Line(human), now, cx).is_some());
        assert!(h.apply_event(Event::Replayed(line(705)), now, cx).is_none());
    });
}

#[test]
fn each_transition_to_urgent_alerts_once() {
    let mut feed = crate::hub::briefings::Feed::default();
    let mut ship = confirmed();
    for (urgent, notify) in [(false, true), (true, true), (false, false), (true, true)] {
        ship.actions[0].urgent = urgent;
        feed.items.insert("aurora".into(), vec![ship.clone()]);
        assert_eq!(feed.record_delivery(), notify);
        assert!(!feed.record_delivery());
        assert_eq!(feed.unread("aurora", &ship.actions[0]), notify);
        feed.read_all();
    }
}

#[gpui_kit::test]
fn activation_requires_an_enabled_route(cx: &mut gpui_kit::TestAppContext) {
    let (_board, hub, cx) = ship(cx);
    hub.update(cx, |h, cx| {
        h.briefings.scope = Scope::read(h, cx);
        assert!(!h.silent_line(&line(801), cx));
        let mut disabled = confirmed();
        disabled.enabled = false;
        h.briefings
            .apply([("aurora".into(), Ok(vec![disabled]))].into());
        assert!(!h.silent_line(&line(802), cx));
    });
}

#[gpui_kit::test]
fn opening_a_request_with_a_channel_fallback_reads_it(cx: &mut gpui_kit::TestAppContext) {
    use crate::hub::attention;
    let (board, hub, cx) = ship(cx);
    hub.update(cx, |h, cx| {
        h.briefings.scope = Scope::read(h, cx);
        let mut ship = confirmed();
        ship.actions[0].kind = "other".into();
        h.briefings
            .apply([("aurora".into(), Ok(vec![ship]))].into());
        cx.notify();
    });
    cx.run_until_parked();
    board.update(cx, |b, cx| {
        let request = attention::requests(b, cx, true, true).pop().unwrap();
        request.open(b, cx);
    });
    cx.run_until_parked();
    hub.read_with(cx, |h, cx| {
        assert_eq!(h.requests(cx).len(), 1);
        assert_eq!(h.request_count(cx), 0);
    });
}
