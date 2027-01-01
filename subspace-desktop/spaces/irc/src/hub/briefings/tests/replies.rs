//! Channel actions use their origin and explicit thread root, never the action ID.
mod fallback;
mod history;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_client_irc::{Event, Line};

use super::board::{press, show_statuses};
use super::fixture;
use crate::fixtures::{channel, message, network_id};
use crate::hub::{Hub, attention};
use crate::tests::{
    initiatives::fleet::{aurora, ship},
    inject,
};
use crate::view;

const SHIP: &str = "#aurora-lark";
const STARBASE: &str = "#aurora-starbase";
const ROOT: &str = "ask-1_A";

enum Page {
    Ship,
    RolledUp,
    Starbase,
}

fn publish(hub: &Entity<Hub>, root: &str, page: Page, cx: &mut VisualTestContext) {
    let mut status = fixture(matches!(page, Page::Ship).then_some("s-lark"));
    let action = &mut status.actions[0];
    action.reference = "channel".into();
    action.kind = "question".into();
    action.title = "Approve the release?".into();
    action.ship_id = (!matches!(page, Page::Starbase)).then(|| "s-lark".into());
    action.thread_root_id = Some(root.into());
    show_statuses(hub, vec![status], cx);
    cx.update(|window, cx| window.render_frame(cx));
}

fn root_message() -> Line {
    let mut line = message(&channel(SHIP), "mira", "What about the release?", 4);
    line.id = Some(ROOT.into());
    line
}

fn message_tags() -> Event {
    Event::Capabilities {
        network: network_id(),
        enabled: vec![crate::thread::MESSAGE_TAGS.into()],
    }
}

/// The server answers a request for the ship channel's history.
fn load_history(hub: &Entity<Hub>, lines: Vec<Line>, cx: &mut VisualTestContext) {
    let buffer = channel(SHIP);
    inject(hub, vec![Event::Around { buffer, lines }], cx);
    cx.run_until_parked();
}

#[gpui_kit::test]
fn reply_opens_messages_and_focuses_the_exact_thread(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    let room = channel(SHIP);
    let mut answer = message(&room, "lark", "Awaiting review.", 5);
    answer.id = Some("answer".into());
    answer.reply_to = Some(ROOT.into());
    inject(
        &hub,
        vec![
            message_tags(),
            Event::Line(root_message()),
            Event::Line(answer),
        ],
        cx,
    );
    let front = board.read_with(cx, |b, _| b.dock.open[&room].entity.clone());
    let channel_input = front.read_with(cx, |v, _| v.composer().clone());
    channel_input.update_in(cx, |input, window, cx| input.set_text("Unsent", window, cx));
    publish(&hub, ROOT, Page::Ship, cx);
    let before = hub.read_with(cx, |hub, _| hub.sent().len());
    press("brief-open-a", cx);
    cx.update(|window, cx| window.render_frame(cx));
    board.read_with(cx, |b, cx| {
        assert!(!crate::view::reading_status(b, cx));
        assert!(crate::view::inspector_open(b, cx));
        assert_eq!(b.inspector_tab, crate::view::InspectorTab::Thread);
        assert!(b.threads.is_pinned(&room));
        let thread = b.threads.shown(&room).unwrap();
        assert_eq!(thread.root_id, ROOT);
        assert_eq!(thread.reply_count, 1);
    });
    cx.simulate_input("My answer");
    cx.run_until_parked();
    press("workspace-inspector-close", cx);
    press("irc-comms-nav", cx);
    board.read_with(cx, |b, _| assert!(b.comms.active));
    cx.update(|window, cx| {
        window.render_frame(cx);
        window.click("irc-request:aurora:a", cx);
    });
    cx.run_until_parked();
    board.read_with(cx, |b, cx| {
        assert!(!b.comms.active);
        assert!(view::inspector_open(b, cx));
        assert_eq!(b.threads.chosen(&room), Some(ROOT));
    });
    cx.simulate_input("!");
    cx.run_until_parked();
    front.read_with(cx, |v, cx| {
        assert_eq!(
            v.reply_drafts.get(ROOT).unwrap().read(cx).text(cx),
            "My answer!"
        );
        assert_eq!(v.composer().read(cx).text(cx), "Unsent");
    });
    assert_eq!(hub.read_with(cx, |hub, _| hub.sent().len()), before);
}

#[test]
fn thread_ids_are_bounded_and_only_for_channel_requests() {
    let mut a = fixture(None).actions.remove(0);
    a.thread_root_id = Some(ROOT.into());
    assert_eq!(attention::thread_root(&a), None);
    a.kind = "approval".into();
    assert_eq!(attention::thread_root(&a), None);
    a.reference = "channel".into();
    assert_eq!(attention::thread_root(&a), Some(ROOT));
    let longest = "z".repeat(128);
    a.thread_root_id = Some(longest.clone());
    assert_eq!(attention::thread_root(&a), Some(longest.as_str()));
    for malformed in ["", "é", "#other/root", "root\n/command", &"a".repeat(129)] {
        a.thread_root_id = Some(malformed.into());
        assert_eq!(attention::thread_root(&a), None);
    }
}

#[gpui_kit::test]
fn starbase_thread_can_outlive_its_agent(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    let mut membership = aurora();
    membership[0]
        .fleet
        .as_mut()
        .unwrap()
        .agents
        .retain(|a| a.user_id != "u-titan");
    hub.update(cx, |hub, cx| {
        hub.initiatives.catalog.clone().update(cx, |catalog, cx| {
            catalog.set_memberships_for_test(Some("fixture-user".into()), Ok(membership), cx)
        })
    });
    let base = channel(STARBASE);
    let mut root = message(&base, "mira", "Approve the release?", 4);
    root.id = Some(ROOT.into());
    inject(
        &hub,
        vec![
            message_tags(),
            Event::Joined {
                buffer: base.clone(),
            },
            Event::Line(root),
        ],
        cx,
    );
    board.update(cx, |b, cx| view::reveal(b, &base, cx));
    cx.run_until_parked();
    board.read_with(cx, |b, cx| {
        let v = b.dock.open[&base].entity.read(cx);
        assert!(crate::compose::ask::agent(&v.roster, &base).is_none());
    });
    // Existing requests can also be opened from Comms without the button guard.
    // Keep an unlinked request unread when nobody can receive the fallback.
    publish(&hub, "", Page::Starbase, cx);
    board.update(cx, |b, cx| {
        let request = attention::requests(b, cx, true, true).pop().unwrap();
        request.open(b, cx);
    });
    cx.run_until_parked();
    board.read_with(cx, |b, cx| {
        let v = b.dock.open[&base].entity.read(cx);
        assert!(v.composer().read(cx).text(cx).is_empty());
        assert_eq!(attention::requests(b, cx, true, true).len(), 1);
    });
    publish(&hub, ROOT, Page::Starbase, cx);
    press("brief-open-a", cx);
    board.read_with(cx, |b, cx| {
        assert!(view::inspector_open(b, cx));
        assert_eq!(b.threads.chosen(&base), Some(ROOT));
        assert!(attention::requests(b, cx, true, true).is_empty());
    });
}
