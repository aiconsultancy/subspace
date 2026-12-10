//! The fleet navigator, joined extra channels and the organisation's HQ.

use serde_json::json;
use subspace_client_irc::{ConnectionStatus, Event};

use super::super::{layout, other_group_key};
use super::fleets::{initiative, joined, outline, owned, rosters};
use crate::fixtures::{at, channel, config, network_id};
use crate::state::IrcState;

/// The fixture network, named `name`, with `channels` joined.
fn network_named(name: &str, channels: &[&str]) -> IrcState {
    let mut network = config();
    network.name = name.to_owned();
    let mut state = IrcState::new(&[network], Vec::new());
    for name in channels {
        state.apply(
            Event::Joined {
                buffer: channel(name),
            },
            at(0),
        );
    }
    state
}

fn two_fleets() -> super::super::Rosters {
    rosters(json!([
        initiative("aurora", "Aurora", &["lark"], ""),
        initiative("borealis", "Borealis", &["vireo"], ""),
    ]))
}

#[test]
fn a_shared_network_shows_fleets_once_and_only_joined_extra_channels() {
    let mut state = network_named("Acme IRC", &["#aurora-lark", "#borealis-vireo", "#lounge"]);
    let groups = layout(&state, &two_fleets(), &Default::default(), &[]);
    assert_eq!(
        outline(&groups),
        owned(&[
            ("Aurora", &["lark"]),
            ("Borealis", &["vireo"]),
            ("Other channels", &["#lounge"]),
        ])
    );
    assert_eq!(groups.groups[2].key, other_group_key(&network_id()));
    assert!(!groups.captions.contains_key(&groups.groups[2].key));
    state.apply(
        Event::Status {
            network: network_id(),
            status: ConnectionStatus::Connecting,
        },
        at(1),
    );
    let reconnecting = layout(&state, &two_fleets(), &Default::default(), &[]);
    assert_eq!(outline(&reconnecting), outline(&groups));
}

#[test]
fn a_shared_network_without_other_channels_has_no_extra_group() {
    let state = network_named("aurora", &["#aurora-lark", "#borealis-vireo"]);
    let groups = layout(&state, &two_fleets(), &Default::default(), &[]);
    let names: Vec<&str> = groups
        .groups
        .iter()
        .map(|group| group.name.as_ref())
        .collect();
    assert_eq!(names, ["Aurora", "Borealis"]);
    // A single fleet without extra channels also occupies one group.
    let one = rosters(json!([initiative("aurora", "Aurora", &["lark"], "")]));
    let state = network_named("aurora", &["#aurora-lark"]);
    let groups = layout(&state, &one, &Default::default(), &[]);
    let names: Vec<&str> = groups
        .groups
        .iter()
        .map(|group| group.name.as_ref())
        .collect();
    assert_eq!(names, ["Aurora"]);
}

#[test]
fn search_finds_a_channel_by_its_network_and_by_its_fleet_in_one_group() {
    let state = network_named("Acme IRC", &["#aurora-lark", "#lounge"]);
    let one = rosters(json!([initiative("aurora", "Aurora", &["lark"], "")]));
    let groups = layout(&state, &one, &Default::default(), &[]);
    let index = super::super::search(&groups);
    for (query, title) in [
        ("Acme IRC lounge", "#lounge"),
        ("Aurora lounge", "#lounge"),
        ("Aurora lark", "lark"),
        ("Acme IRC lark", "lark"),
    ] {
        let found = index.search(query, 5);
        let titles: Vec<&str> = found.iter().map(|hit| hit.1.title.as_ref()).collect();
        assert!(titles.contains(&title), "{query}: {titles:?}");
    }
}

#[test]
fn api_ship_and_audit_rows_replace_legacy_navigator_entries() {
    let rosters = short_ship_roster();
    let state = joined([
        channel("#aurora-command"),
        channel("#aurora-audit"),
        channel("#aurora-fleet-audit"),
        channel("#shipmate"),
        channel("#aurora-shipmate"),
        channel("#lounge"),
    ]);
    let layout = layout(&state, &rosters, &Default::default(), &[]);
    assert_eq!(
        outline(&layout),
        owned(&[
            ("Aurora", &["command", "fleet-audit", "shipmate"]),
            ("Other channels", &["#lounge"]),
        ])
    );
}

#[test]
fn organisation_hq_sits_outside_the_fleet_group() {
    let hq = channel("#org-hq");
    let state = joined([hq.clone()]);
    let roster = short_ship_roster();
    let unrelated = layout(&state, &roster, &Default::default(), &[]);
    assert!(unrelated.headquarters.is_empty());
    assert_eq!(
        outline(&unrelated),
        owned(&[("Aurora", &[]), ("Other channels", &["#org-hq"])])
    );
    let mut configured = config();
    configured.channels.push("#org-hq".into());
    let with_hq = layout(&state, &roster, &Default::default(), &[configured]);
    assert_eq!(outline(&with_hq), owned(&[("Aurora", &[])]));
    assert_eq!(with_hq.headquarters.len(), 1);
    assert_eq!(with_hq.buffers.get(&with_hq.headquarters[0].key), Some(&hq));
}

fn short_ship_roster() -> super::super::Rosters {
    rosters(json!([{
        "id": "nav", "name": "Navigation", "channels": "#aurora-nav",
        "fleet": {
            "id": "aurora", "slug": "aurora", "name": "Aurora",
            "agents": [{"userId": "captain", "name": "shipmate", "ircNick": "shipmate",
                        "rank": "captain", "available": true}]
        }
    }]))
}

#[test]
fn a_listed_replacement_keeps_the_joined_legacy_channel_available() {
    let legacy = channel("#aurora-shipmate");
    let mut state = joined([legacy.clone()]);
    state.apply(
        Event::ChannelList {
            network: network_id(),
            channels: vec![subspace_client_irc::ListedChannel {
                name: "#shipmate".into(),
                users: 3,
                topic: String::new(),
            }],
        },
        at(0),
    );
    let layout = layout(&state, &short_ship_roster(), &Default::default(), &[]);
    assert!(layout.buffers.values().any(|buffer| buffer == &legacy));
    assert!(layout.listed.is_empty());
    assert_eq!(outline(&layout), owned(&[("Aurora", &["shipmate"])]));
}

#[test]
fn recorded_legacy_audit_joins_the_standard_rooms_above_ships() {
    let state = joined([
        channel("#aurora-fleet-starbase"),
        channel("#aurora-fleet-command"),
        channel("#Aurora-Fleet-Audit"),
        channel("#aurora-lark"),
    ]);
    let one = rosters(json!([{
        "id": "nav", "name": "Navigation", "channels": "#aurora-fleet-audit",
        "fleet": {
            "id": "aurora", "slug": "aurora", "name": "Aurora",
            "starbaseChannel": "#aurora-fleet-starbase", "commandChannel": "#aurora-fleet-command",
            "agents": [{"userId": "captain", "name": "lark", "ircNick": "aurora-lark",
                        "rank": "captain", "available": true}]
        }
    }]));
    let groups = layout(&state, &one, &Default::default(), &[]);
    assert_eq!(
        outline(&groups),
        owned(&[("Aurora", &["starbase", "command", "fleet-audit", "lark"]),])
    );
}
