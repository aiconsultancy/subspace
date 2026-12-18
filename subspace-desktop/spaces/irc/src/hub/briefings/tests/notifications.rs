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
        assert_eq!(h.channel_attention(&room, cx), Some((1, true)));
        h.briefings.apply(update(confirmed()));
        assert_eq!(h.channel_attention(&room, cx), Some((0, false)));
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
        assert_eq!(h.channel_attention(&room, cx), Some((0, false)));
        assert_eq!(audit::comms_unread(h, cx), (1, false));
        assert_eq!(audit::attention_count(h, cx), 1);
        let mut elsewhere = line(500);
        elsewhere.buffer = channel("#aurora-starbase");
        assert!(!h.silent_line(&elsewhere, cx));
        let mut unsigned = line(500);
        unsigned.account = None;
        assert!(!h.silent_line(&unsigned, cx));
        let mut newer = line(501);
        newer.time = crate::fixtures::at(12);
        assert!(!h.silent_line(&newer, cx));
        let mut human = line(502);
        human.from = Some("mira".into());
        human.account = human.from.clone();
        assert!(!h.silent_line(&human, cx));
        let mut reply = line(503);
        reply.reply_to = Some("direct".into());
        assert!(!h.silent_line(&reply, cx));
    });
}
