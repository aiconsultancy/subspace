//! The Thread tab's **View in Session Flow** action: shown on fleet channel
//! threads when a responder for `OpenSessionFlowThread` is registered, hidden
//! without the responder or on non-fleet channels.

use std::cell::RefCell;
use std::rc::Rc;

use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;
use subspace_client_fleet::navigation::OpenSessionFlowThread;
use subspace_client_irc::{ConnectionStatus, Event};
use subspace_framework::dashboard::contracts::{self, BoardContracts, Declaration, MessageKey};
use subspace_framework::dashboard::{BoardNavigation, Dashboard as _, DashboardEvent};

use super::super::super::remove::settle;
use super::super::super::{inject, mount, settings};
use super::{MESSAGE_TAGS, SHIP, finished, thread_tab};
use crate::fixtures::{channel, message, network_id};
use crate::{Irc, back, view};

const SESSION_FLOW_RESPONDER: BoardContracts =
    BoardContracts::new(&[Declaration::responds::<OpenSessionFlowThread>()]);

fn install_session_flow_contract(cx: &mut gpui_kit::App) {
    contracts::install(
        vec![
            (crate::ID, Irc::contracts()),
            ("session-flow", SESSION_FLOW_RESPONDER),
        ],
        cx,
    );
}

#[gpui_kit::test]
fn fleet_thread_action_opens_session_flow_with_return_point_and_hides_without_responder(
    cx: &mut TestAppContext,
) {
    let (board, _, cx) = finished(cx, &[MESSAGE_TAGS]);
    let room = channel(SHIP);
    thread_tab(&board, cx);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);

    // Without a registered Session Flow responder, the button stays hidden.
    assert!(cx.update(|window, _| window.try_find("irc-thread-session-flow").is_none()));

    // Register Session Flow responder -> button appears and navigates with return origin.
    cx.update(|_, cx| install_session_flow_contract(cx));
    board.update(cx, |_, cx| cx.notify());
    settle(cx);
    assert!(cx.update(|window, _| window.try_find("irc-thread-session-flow").is_some()));

    let navigated = Rc::new(RefCell::new(None::<BoardNavigation>));
    let capture = Rc::clone(&navigated);
    let _sub = cx.update(|_, cx| {
        cx.subscribe(&board, move |_, event, _| {
            if let DashboardEvent::Navigate(navigation) = event {
                *capture.borrow_mut() = Some(navigation.clone());
            }
        })
    });

    cx.update(|window, cx| window.click("irc-thread-session-flow", cx));
    cx.run_until_parked();

    let navigation = navigated
        .borrow_mut()
        .take()
        .expect("session flow navigation");
    assert_eq!(
        navigation.responder,
        MessageKey::request::<OpenSessionFlowThread>()
    );
    assert_eq!(
        OpenSessionFlowThread::parse(&navigation.url),
        Some(OpenSessionFlowThread {
            fleet: "aurora".to_owned(),
            transport: "irc".to_owned(),
            channel: SHIP.to_owned(),
            root: "ask1".to_owned(),
        })
    );
    assert_eq!(navigation.origin, back::place(&room));
}

#[gpui_kit::test]
fn non_fleet_channel_thread_hides_session_flow_action(cx: &mut TestAppContext) {
    let (board, hub, cx) = mount(cx, settings());
    cx.update(|_, cx| install_session_flow_contract(cx));
    let room = channel("#general");
    let mut root = message(&room, "mira", "Hello non-fleet thread", 4);
    root.id = Some("plain-root".to_owned());
    let mut reply = message(&room, "alex", "Reply in plain channel", 5);
    reply.id = Some("plain-reply".to_owned());
    reply.reply_to = Some("plain-root".to_owned());
    inject(
        &hub,
        vec![
            Event::Status {
                network: network_id(),
                status: ConnectionStatus::Connected {
                    nick: "subspace".to_owned(),
                },
            },
            Event::Joined {
                buffer: room.clone(),
            },
            Event::Line(root),
            Event::Line(reply),
        ],
        cx,
    );
    board.update(cx, |board, cx| {
        view::reveal(board, &room, cx);
        board.threads.choose(&room, "plain-root".to_owned());
        board.threads.refresh(&hub.read(cx).state);
        board.inspector_tab = view::InspectorTab::Thread;
        cx.notify();
    });
    settle(cx);

    // Confirm the thread itself rendered, while the fleet-only Session Flow button is hidden.
    assert!(cx.update(|window, _| window.try_find("irc-thread").is_some()));
    assert!(cx.update(|window, _| window.try_find("irc-thread-session-flow").is_none()));
}
