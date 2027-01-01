//! A thread's older messages arrive after the click, when the request or the
//! channel in front may have changed.
use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;
use subspace_client_irc::{Command, Event};

use super::super::board::press;
use super::{Page, ROOT, SHIP, STARBASE, load_history, publish, root_message};
use crate::fixtures::channel;
use crate::hub::attention;
use crate::tests::{initiatives::fleet::ship, inject};
use crate::view;

#[gpui_kit::test]
fn starbase_question_loads_only_the_source_channel_and_rechecks_after_history(
    cx: &mut TestAppContext,
) {
    let (board, hub, cx) = ship(cx);
    let room = channel(SHIP);
    let base = channel(STARBASE);
    inject(
        &hub,
        vec![Event::Joined {
            buffer: base.clone(),
        }],
        cx,
    );
    board.update(cx, |b, cx| view::reveal(b, &base, cx));
    cx.run_until_parked();
    publish(&hub, ROOT, Page::RolledUp, cx);
    board.read_with(cx, |b, _| assert_eq!(b.dock.focused.as_ref(), Some(&base)));
    press("brief-open-a", cx);
    board.read_with(cx, |b, _| assert_eq!(b.dock.focused.as_ref(), Some(&room)));
    hub.read_with(cx, |hub, _| {
        assert!(hub.sent().iter().any(|command| {
            matches!(command, Command::LoadAround {buffer, id: Some(id), ..}
                if *buffer == room && id == ROOT)
        }));
    });
    load_history(&hub, vec![root_message()], cx);
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("irc-reply-editor").is_none());
        assert_eq!(
            window.find("irc-thread-reply-refused").label(),
            Some(crate::thread::NO_REPLY_TAG)
        );
    });
    board.read_with(cx, |b, _| assert_eq!(b.threads.chosen(&room), Some(ROOT)));
}

#[gpui_kit::test]
fn changed_request_during_history_load_does_not_open_or_mark_read(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    publish(&hub, ROOT, Page::Ship, cx);
    press("brief-open-a", cx);
    publish(&hub, "new-root", Page::Ship, cx);
    load_history(&hub, vec![root_message()], cx);
    board.read_with(cx, |b, cx| {
        assert!(b.threads.chosen(&channel(SHIP)).is_none());
        assert_eq!(attention::requests(b, cx, true, true).len(), 1);
    });
}

#[gpui_kit::test]
fn history_after_a_channel_switch_cannot_steal_focus(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    let base = channel(STARBASE);
    inject(
        &hub,
        vec![Event::Joined {
            buffer: base.clone(),
        }],
        cx,
    );
    publish(&hub, ROOT, Page::Ship, cx);
    press("brief-open-a", cx);
    board.update(cx, |b, cx| view::reveal(b, &base, cx));
    cx.run_until_parked();
    load_history(&hub, vec![root_message()], cx);
    board.read_with(cx, |b, cx| {
        assert_eq!(b.dock.focused.as_ref(), Some(&base));
        assert!(b.threads.chosen(&channel(SHIP)).is_none());
        assert_eq!(attention::requests(b, cx, true, true).len(), 1);
    });
}
