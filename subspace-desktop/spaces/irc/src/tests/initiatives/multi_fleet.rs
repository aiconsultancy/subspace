use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, TestAppContext, VisualTestContext, px};
use serde_json::json;
use subspace_api_client::model::MemberInitiative;
use subspace_client_irc::{BufferKey, Command, ConnectionStatus, Event, NetworkId, Target};
use subspace_framework::client_test_support::Mock;
use subspace_framework::dashboard::ListDashboard as _;

use super::super::{inject, mount, settings};
use super::navigator::mention;
use super::settle;
use crate::fixtures::{channel, message, network_id};
use crate::hub::Hub;
use crate::{Irc, rows};

fn memberships(secondary_port: u16) -> Vec<MemberInitiative> {
    let aurora = json!({
        "id": "aurora", "name": "Aurora", "ircHost": "127.0.0.1",
        "ircPort": 16667, "starbaseChannel": "#aurora-starbase"
    });
    let borealis = json!({
        "id": "borealis", "name": "Borealis", "ircHost": "127.0.0.1",
        "ircPort": secondary_port, "starbaseChannel": "#borealis-starbase"
    });
    let api =
        Mock::new(move |request| {
            match request.path.as_str() {
        "/api/v1/me/initiatives" => (200, json!({"items": [
            {"id": "one", "name": "Survey", "channels": "#survey",
             "fleetId": "aurora", "fleet": aurora, "effectiveFleetIds": ["aurora", "borealis"]},
            {"id": "two", "name": "Observatory", "channels": "#observatory",
             "fleetId": "aurora", "fleet": aurora, "effectiveFleetIds": ["aurora"]}
        ]}).to_string()),
        "/api/v1/fleets/borealis" => (200, borealis.to_string()),
        _ => (404, "{}".into()),
    }
        });
    subspace_api_client::Client::loopback(&format!("{}/api", api.base_url()), None)
        .unwrap()
        .member_initiatives()
        .unwrap()
}

fn secondary() -> NetworkId {
    NetworkId("secondary".into())
}

fn setup(
    cx: &mut TestAppContext,
    same_server: bool,
) -> (Entity<Irc>, Entity<Hub>, &mut VisualTestContext) {
    let mut config = settings();
    let port = if same_server { 16667 } else { 16668 };
    if !same_server {
        let mut network = config.networks[0].clone();
        network.id = secondary();
        network.port = port;
        config.networks.push(network);
    }
    let (board, hub, cx) = mount(cx, config);
    let catalog = hub.read_with(cx, |hub, _| hub.initiatives.catalog.clone());
    let items = memberships(port);
    catalog.update(cx, |catalog, cx| {
        catalog.set_memberships_for_test(Some("fixture-user".into()), Ok(items), cx);
        catalog.pick("one", cx);
    });
    settle(cx);
    (board, hub, cx)
}

fn autojoin(network: NetworkId, channels: &[&str]) -> Command {
    Command::SetAutojoin {
        network,
        channels: Some(channels.iter().map(|name| (*name).into()).collect()),
    }
}

#[gpui_kit::test]
fn joins_each_fleet_on_its_server_and_restores_routes_after_switching(cx: &mut TestAppContext) {
    let (board, hub, cx) = setup(cx, false);
    hub.read_with(cx, |hub, _| {
        assert!(
            hub.sent()
                .contains(&autojoin(network_id(), &["#aurora-starbase", "#survey"]))
        );
        assert!(
            hub.sent()
                .contains(&autojoin(secondary(), &["#borealis-starbase"]))
        );
    });
    let first = rows::fleet_group_key(&network_id(), "aurora");
    let second = rows::fleet_group_key(&secondary(), "borealis");
    board.read_with(cx, |board, _| {
        assert!(board.list.groups().iter().any(|group| group.key == first));
        assert!(board.list.groups().iter().any(|group| group.key == second));
        assert!(!board.list.is_folded(&first) && !board.list.is_folded(&second));
    });
    let before = hub.read_with(cx, |hub, _| hub.sent().len());
    let catalog = hub.read_with(cx, |hub, _| hub.initiatives.catalog.clone());
    catalog.update(cx, |catalog, cx| catalog.pick("two", cx));
    settle(cx);
    hub.read_with(cx, |hub, _| {
        let commands = &hub.sent()[before..];
        assert!(commands.contains(&autojoin(
            network_id(),
            &["#aurora-starbase", "#observatory"]
        )));
        assert!(commands.contains(&Command::SetAutojoin {
            network: secondary(),
            channels: None
        }));
    });
    board.read_with(cx, |board, _| {
        assert!(board.list.groups().iter().any(|group| group.key == first));
        assert!(!board.list.groups().iter().any(|group| group.key == second));
    });
}

#[gpui_kit::test]
fn a_channel_from_another_fleet_stays_available_through_reconnect(cx: &mut TestAppContext) {
    let (board, hub, cx) = setup(cx, false);
    let room = BufferKey {
        network: secondary(),
        target: Target::Channel("#borealis-starbase".into()),
    };
    let catalog = hub.read_with(cx, |hub, _| hub.initiatives.catalog.clone());
    catalog.update(cx, |catalog, cx| catalog.pick("two", cx));
    inject(
        &hub,
        vec![Event::Joined {
            buffer: room.clone(),
        }],
        cx,
    );
    settle(cx);
    let assert_visible = |board: &Irc| {
        let other = rows::other_group_key(&secondary());
        let group = board
            .list
            .groups()
            .iter()
            .find(|group| group.key == other)
            .unwrap();
        assert!(
            group
                .rows
                .iter()
                .any(|row| row.key == rows::row_key(&room) && row.title == "#borealis-starbase")
        );
        assert!(
            !board
                .list
                .groups()
                .iter()
                .any(|group| group.key == rows::fleet_group_key(&secondary(), "borealis"))
        );
    };
    board.read_with(cx, |board, _| assert_visible(board));
    inject(
        &hub,
        vec![Event::Status {
            network: secondary(),
            status: ConnectionStatus::Reconnecting {
                attempt: 1,
                delay_secs: 5,
                error: String::new(),
            },
        }],
        cx,
    );
    settle(cx);
    board.read_with(cx, |board, _| assert_visible(board));
}

#[gpui_kit::test]
fn shared_server_joins_both_fleets_and_folding_keeps_the_mention(cx: &mut TestAppContext) {
    let (board, hub, cx) = setup(cx, true);
    let joined = autojoin(
        network_id(),
        &["#aurora-starbase", "#borealis-starbase", "#survey"],
    );
    hub.read_with(cx, |hub, _| assert!(hub.sent().contains(&joined)));
    let fleet = rows::fleet_group_key(&network_id(), "borealis");
    let room = BufferKey {
        network: network_id(),
        target: Target::Channel("#borealis-starbase".into()),
    };
    let survey = channel("#survey");
    inject(
        &hub,
        vec![
            Event::Joined {
                buffer: room.clone(),
            },
            Event::Joined {
                buffer: survey.clone(),
            },
        ],
        cx,
    );
    board.update(cx, |board, _| board.list.toggle(&fleet));
    inject(
        &hub,
        vec![Event::Line(mention(message(&room, "mira", "A word?", 9)))],
        cx,
    );
    settle(cx);
    board.read_with(cx, |board, cx| {
        let held = board
            .list
            .groups()
            .iter()
            .find(|group| group.key == fleet)
            .unwrap();
        assert!(held.rows.iter().any(|row| row.key == rows::row_key(&room)));
        assert!(
            !held
                .rows
                .iter()
                .any(|row| row.key == rows::row_key(&survey))
        );
        assert!(board.list.is_folded(&fleet));
        assert_eq!(
            board.group_indicators(held, cx)[0].label.as_ref(),
            "You were mentioned in this group"
        );
    });
    hub.read_with(cx, |hub, _| assert_eq!(hub.sent().last(), Some(&joined)));
}

#[gpui_kit::test]
fn the_initiative_picker_has_space_above_comms(cx: &mut TestAppContext) {
    let (_, _, cx) = setup(cx, true);
    cx.update(|window, _| {
        let nav = window.within("workspace-navigator");
        assert!(nav.try_find("irc-fleet-button").is_none());
        let picker = nav.find("irc-initiative-button");
        assert_eq!(picker.label(), Some("Initiative: Survey"));
        assert!(nav.find("irc-comms-nav").bounds().top() - picker.bounds().bottom() >= px(4.));
    });
}
