use super::{Scope, confirmed, line};
use crate::fixtures::{channel, message};
use crate::hub::audit;
use crate::tests::{initiatives::fleet::ship, inject};
use subspace_client_irc::Event;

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
    let mut direct = message(&room, "alex", "Yes", 5);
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
fn operator_broadcast_replies_and_keywords_stay_in_messages(cx: &mut gpui_kit::TestAppContext) {
    let (_board, hub, cx) = ship(cx);
    let room = channel("#aurora-lark");
    let mut own = message(&room, "subspace", "Maintenance", 6);
    own.own = true;
    own.id = Some("broadcast".into());
    hub.update(cx, |h, cx| {
        h.briefings.scope = Scope::read(h, cx);
        h.briefings
            .apply([("aurora".into(), Ok(vec![confirmed()]))].into());
        cx.notify();
    });
    cx.run_until_parked();
    inject(&hub, vec![Event::Line(own.clone())], cx);
    let mut traffic = Vec::new();
    for id in 0..91 {
        let mut automatic = line(id);
        automatic.reply_to = own.id.clone();
        hub.read_with(cx, |h, cx| assert!(h.silent_line(&automatic, cx)));
        traffic.push(Event::Line(automatic));
    }
    let mut other = line(91);
    other.from = Some("mira".into());
    other.account = other.from.clone();
    other.text = "@alex please check the subspace build".into();
    hub.read_with(cx, |h, cx| assert!(h.silent_line(&other, cx)));
    traffic.push(Event::Line(other.clone()));
    inject(&hub, traffic, cx);
    hub.read_with(cx, |h, cx| {
        assert_eq!(h.channel_counts(&room, cx), Some((1, 0)));
        assert_eq!(audit::comms_unread(h, cx), (1, false));
        assert_eq!(audit::attention_count(h, cx), 1);
        assert!(h.state.buffer(&room).unwrap().unread >= 92);
    });
    let mut addressed = other.clone();
    addressed.id = Some("addressed".into());
    addressed.text = "Subspace: please check".into();
    other.reply_to = own.id;
    other.id = Some("reply".into());
    inject(&hub, vec![Event::Line(other), Event::Line(addressed)], cx);
    hub.read_with(cx, |h, cx| {
        assert_eq!(h.channel_counts(&room, cx), Some((3, 1)));
        assert_eq!(audit::comms_unread(h, cx), (3, true));
        assert_eq!(audit::attention_count(h, cx), 3);
    });
}

#[gpui_kit::test]
fn formatted_personal_addresses_alert_and_count_without_raw_highlights(
    cx: &mut gpui_kit::TestAppContext,
) {
    let (_board, hub, cx) = ship(cx);
    let room = channel("#aurora-lark");
    hub.update(cx, |h, cx| {
        h.briefings.scope = Scope::read(h, cx);
        h.briefings
            .apply([("aurora".into(), Ok(vec![confirmed()]))].into());
        let mut human = line(801);
        human.account = None;
        human.highlight = false;
        human.text = "Please check @\x0304subspace".into();
        let now = crate::fixtures::at(12);
        assert!(h.apply_event(Event::Line(human), now, cx).is_some());
        h.comms.refresh(&h.state);
        assert_eq!(h.channel_counts(&room, cx), Some((2, 1)));
        assert_eq!(audit::comms_unread(h, cx), (2, true));
    });
}
