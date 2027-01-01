//! A request whose thread cannot be opened offers a draft in its channel.
use gpui_kit::TestAppContext;
use subspace_client_irc::Event;

use super::super::board::press;
use super::{Page, ROOT, SHIP, load_history, publish, root_message};
use crate::fixtures::{channel, message};
use crate::tests::{initiatives::fleet::ship, inject};

#[gpui_kit::test]
fn expired_root_never_replies_to_the_latest_message(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    let room = channel(SHIP);
    let mut retained = message(&room, "mira", "Earlier reply", 5);
    retained.id = Some("retained".into());
    retained.reply_to = Some(ROOT.into());
    let mut latest = message(&room, "mira", "Unrelated", 6);
    latest.id = Some("recent".into());
    inject(&hub, vec![Event::Line(retained), Event::Line(latest)], cx);
    publish(&hub, ROOT, Page::Ship, cx);
    press("brief-open-a", cx);
    load_history(&hub, vec![], cx);
    board.read_with(cx, |b, cx| {
        assert!(b.threads.chosen(&room).is_none());
        let view = b.dock.open[&room].entity.read(cx);
        assert_eq!(
            view.composer().read(cx).text(cx),
            "/ask Regarding “Approve the release?”, "
        );
    });
}

#[gpui_kit::test]
fn a_reply_id_cannot_redirect_a_request_into_another_thread(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    let mut nested = root_message();
    nested.reply_to = Some("unrelated-root".into());
    inject(&hub, vec![Event::Line(nested)], cx);
    publish(&hub, ROOT, Page::Ship, cx);
    press("brief-open-a", cx);
    board.read_with(cx, |b, cx| {
        let room = channel(SHIP);
        assert!(b.threads.chosen(&room).is_none());
        let view = b.dock.open[&room].entity.read(cx);
        assert_eq!(
            view.composer().read(cx).text(cx),
            "/ask Regarding “Approve the release?”, "
        );
    });
}

#[gpui_kit::test]
fn an_invalid_root_offers_only_a_channel_draft(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    publish(&hub, "other-room/root", Page::Ship, cx);
    let before = hub.read_with(cx, |hub, _| hub.sent().len());
    press("brief-open-a", cx);
    board.read_with(cx, |b, cx| {
        let view = b.dock.open[&channel(SHIP)].entity.read(cx);
        assert_eq!(
            view.composer().read(cx).text(cx),
            "/ask Regarding “Approve the release?”, "
        );
    });
    assert_eq!(hub.read_with(cx, |hub, _| hub.sent().len()), before);
}

#[gpui_kit::test]
fn attachment_only_draft_is_left_alone(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    let front = board.read_with(cx, |b, _| b.dock.open[&channel(SHIP)].entity.clone());
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("notes.txt");
    std::fs::write(&path, "Fixture notes").unwrap();
    front.update(cx, |v, cx| {
        crate::uploads::outgoing::paths(v, vec![path], cx)
    });
    cx.run_until_parked();
    publish(&hub, "", Page::Ship, cx);
    press("brief-open-a", cx);
    front.read_with(cx, |v, cx| {
        assert!(!v.reading_status(cx));
        assert_eq!(v.tray.items.len(), 1);
        assert!(v.composer().read(cx).text(cx).is_empty());
    });
}
