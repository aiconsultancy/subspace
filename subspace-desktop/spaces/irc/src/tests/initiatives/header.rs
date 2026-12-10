use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;
use subspace_client_irc::{Command, ConnectionStatus, Event};
use subspace_framework::dashboard::{Dashboard as _, Tokens, workspace};

use super::super::{inject, mount, settings};
use super::{member_of_the_catalogue, settle};
use crate::fixtures::network_id;

#[gpui_kit::test]
fn local_network_actions_live_in_the_pane_toolbar(cx: &mut TestAppContext) {
    let mut config = settings();
    config.networks[0].host = "irc.example.test".into();
    let (board, hub, cx) = mount(cx, config);
    member_of_the_catalogue(&hub, cx);
    settle(cx);
    cx.update(|window, cx| {
        assert!(
            board
                .update(cx, |board, cx| board.render_toolbar(window, cx))
                .is_none()
        );
        assert!(window.try_find("irc-initiative-button").is_none());
        assert!(window.try_find("irc-heading").is_none());
        let toolbar = window.find("irc-toolbar").bounds();
        let dock = window.find("dock-area").bounds();
        assert!(toolbar.bottom() <= dock.top());
        let row = window.within("irc-toolbar");
        for id in ["irc-find", "irc-more"] {
            assert!(row.find(id).visible(), "missing {id}");
        }
        for id in ["irc-connection", "irc-join"] {
            assert!(row.try_find(id).is_none(), "{id} is in the More menu");
        }
        assert!(
            row.try_find("irc-members-toggle").is_none(),
            "the status bar's inspector switch shows and hides the members"
        );
        assert!(
            row.try_find("workspace-inspector-toggle").is_none(),
            "the dock switches are the status bar's"
        );
        assert!(
            window.find("irc-navigator-menu").visible(),
            "the navigator has its channel and server menu"
        );
        assert_eq!(
            window.find("irc-navigator-menu").label(),
            Some("Channel and server commands"),
            "the accessible name stays independent of availability"
        );
        window.click("irc-more", cx);
    });
    crate::tests::remove::settle(cx);
    crate::tests::remove::choose("Connect", cx);
    hub.read_with(cx, |hub, _| {
        assert!(hub.sent().contains(&Command::Connect(network_id())));
    });
}

#[gpui_kit::test]
fn the_navigator_holds_the_picker_and_the_toolbar_keeps_its_actions(cx: &mut TestAppContext) {
    let (board, hub, cx) = mount(cx, settings());
    member_of_the_catalogue(&hub, cx);
    inject(
        &hub,
        vec![Event::Status {
            network: network_id(),
            status: ConnectionStatus::Connected {
                nick: "tester".into(),
            },
        }],
        cx,
    );
    settle(cx);
    cx.update(|window, cx| {
        assert!(
            window
                .within("workspace-navigator")
                .find("irc-initiative-button")
                .visible()
        );
        let row = window.within("irc-toolbar");
        assert!(row.try_find("irc-initiative-button").is_none());
        let heading = row.find("irc-header").bounds();
        let more = row.find("irc-more").bounds();
        assert!(
            heading.right() <= more.left(),
            "the heading {heading:?} then More {more:?}"
        );
        // With no tab strip the toolbar is the pane's strip, level with
        // both docks' headers.
        let line = window.find("irc-toolbar").bounds().bottom();
        for id in ["workspace-navigator-header", "workspace-inspector-header"] {
            let edge = window.find(id).bounds().bottom();
            assert!(
                (edge - line).abs() < gpui_kit::px(0.5),
                "{id} at {edge:?}, the toolbar at {line:?}"
            );
        }
        window.click("irc-navigator-menu", cx);
    });
    crate::tests::remove::settle(cx);
    crate::tests::remove::choose("Join channel…", cx);
    board.read_with(cx, |board, _| assert!(board.join.is_some()));
}

#[gpui_kit::test]
fn headquarters_is_a_destination_directly_below_comms(cx: &mut TestAppContext) {
    let mut saved = settings();
    saved.networks[0].channels.push("#org-hq".into());
    let (board, hub, cx) = mount(cx, saved);
    member_of_the_catalogue(&hub, cx);
    let room = crate::fixtures::channel("#org-hq");
    let row = crate::rows::row_key(&room);
    inject(
        &hub,
        vec![Event::Joined {
            buffer: room.clone(),
        }],
        cx,
    );
    settle(cx);
    cx.update(|window, cx| {
        let comms = window.find("irc-comms-nav").bounds();
        let hq = window.find(row.clone());
        assert_eq!(hq.label(), Some("HQ"));
        assert!(comms.bottom() <= hq.bounds().top());
        window.click(row.clone(), cx);
    });
    settle(cx);
    board.read_with(cx, |board, _| {
        assert_eq!(board.dock.focused.as_ref(), Some(&room));
        assert!(board.list.rows().all(|other| other.key != row));
    });
}

#[gpui_kit::test]
fn without_pickers_the_heading_starts_at_the_text_edge(cx: &mut TestAppContext) {
    let (_board, hub, cx) = mount(cx, settings());
    inject(
        &hub,
        vec![Event::Status {
            network: network_id(),
            status: ConnectionStatus::Connected {
                nick: "tester".into(),
            },
        }],
        cx,
    );
    settle(cx);
    cx.update(|window, cx| {
        assert!(window.try_find("workspace-navigator").is_some());
        assert!(window.try_find("irc-initiative-button").is_none());
        let toolbar = window.find("irc-toolbar").bounds();
        let heading = window.find("irc-header").bounds();
        let edge = toolbar.left() + workspace::text_edge(&Tokens::current(cx));
        assert!(
            (heading.left() - edge).abs() < gpui_kit::px(0.5),
            "the heading starts at {:?}, the text edge at {edge:?}",
            heading.left()
        );
    });
}

#[gpui_kit::test]
fn a_single_fleet_keeps_only_the_initiative_selector(cx: &mut TestAppContext) {
    let (_, hub, cx) = mount(cx, settings());
    let catalog = hub.read_with(cx, |hub, _| hub.initiatives.catalog.clone());
    let memberships = serde_json::from_value(serde_json::json!([{
        "id": "aurora-work", "name": "Aurora Work", "channels": "#aurora-work",
        "fleetId": "aurora",
        "fleet": {"id": "aurora", "name": "Aurora", "ircHost": "irc.example.test", "ircPort": 6697, "ircTls": true}
    }])).unwrap();
    catalog.update(cx, |catalog, cx| {
        catalog.set_memberships_for_test(Some("fixture-user".into()), Ok(memberships), cx);
    });
    settle(cx);
    cx.update(|window, _| {
        let nav = window.within("workspace-navigator");
        assert!(nav.try_find("irc-fleet-button").is_none());
        assert_eq!(
            nav.find("irc-initiative-button").label(),
            Some("Initiative: Aurora Work")
        );
    });
}
