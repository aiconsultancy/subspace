use serde_json::{Value, json};
use subspace_api_client::model::Fleet;

use super::{Agent, ChannelKind, Rank, Roster};

/// An API agent: `nick` is its IRC nick, when the API knows it.
pub(crate) fn agent(name: &str, rank: &str, nick: Option<&str>, ship: Option<&str>) -> Value {
    json!({
        "userId": format!("user-{name}"), "name": name, "rank": rank,
        "shipId": ship.map(|ship| format!("ship-{ship}")), "ship": ship,
        "ircNick": nick, "shipChannel": null, "available": true,
    })
}

/// A fleet whose record names no channels, so the standard names stand in.
pub(crate) fn fleet(slug: &str, agents: Vec<Value>) -> Fleet {
    fleet_with(slug, agents, json!({}))
}

/// A fleet with `extra` fields, such as its recorded channels.
pub(crate) fn fleet_with(slug: &str, agents: Vec<Value>, extra: Value) -> Fleet {
    let mut value = json!({
        "id": format!("fleet-{slug}"), "slug": slug, "name": slug,
        "ircHost": "irc.example.test", "ircPort": 6697, "ircTls": true,
        "agents": agents,
    });
    if let (Some(fields), Some(extra)) = (value.as_object_mut(), extra.as_object()) {
        fields.extend(extra.clone());
    }
    serde_json::from_value(value).unwrap()
}

/// The aurora fleet: rear admiral `admiral-titan` (nick `aurora-admiral`),
/// the captains of the ships Lark and Ouzel (a captain is named by its
/// ship), crew member Wren on Lark, and the captain of the ship Castor,
/// whose nick the API does not record.
pub(crate) fn aurora() -> Fleet {
    fleet(
        "aurora",
        vec![
            agent("admiral-titan", "rearAdmiral", Some("aurora-admiral"), None),
            agent("aurora-lark", "captain", Some("aurora-lark"), Some("Lark")),
            agent(
                "aurora-ouzel",
                "captain",
                Some("aurora-ouzel"),
                Some("Ouzel"),
            ),
            agent("Wren", "crew", Some("aurora-wren"), Some("Lark")),
            agent("aurora-castor", "captain", None, Some("Castor")),
        ],
    )
}

fn ship(captain: &str) -> Option<ChannelKind> {
    Some(ChannelKind::Ship {
        captain: captain.to_owned(),
    })
}

#[test]
fn ranks_come_from_the_api_s_nicks_and_never_from_names() {
    let aurora = aurora();
    let roster = Roster::new([&aurora]);
    assert_eq!(roster.rank("aurora-admiral"), Some(Rank::RearAdmiral));
    assert_eq!(roster.rank("Aurora-Lark"), Some(Rank::Captain), "any case");
    assert_eq!(roster.rank("aurora-ouzel"), Some(Rank::Captain));
    assert_eq!(roster.rank("aurora-wren"), Some(Rank::Crew));
    for name in [
        "admiral-titan",
        "aurora-admiral-titan",
        "lark",
        "castor",
        "aurora-castor",
    ] {
        assert_eq!(roster.rank(name), None, "{name}: a name decides nothing");
    }
}

#[test]
fn each_agent_talks_in_its_ship_channel_or_the_starbase() {
    let aurora = aurora();
    let roster = Roster::new([&aurora]);
    let channel = |nick: &str| roster.agent(nick).and_then(|agent| agent.channel.clone());
    assert_eq!(
        channel("aurora-admiral").as_deref(),
        Some("#aurora-starbase")
    );
    assert_eq!(channel("aurora-lark").as_deref(), Some("#aurora-lark"));
    assert_eq!(
        channel("aurora-wren").as_deref(),
        Some("#aurora-lark"),
        "crew talk in their captain's ship channel"
    );
    assert_eq!(
        roster.agent("aurora-ouzel"),
        Some(&Agent {
            rank: Rank::Captain,
            channel: Some("#aurora-ouzel".into()),
            recorded: false,
            user_id: "user-aurora-ouzel".into(),
            ship: Some("Ouzel".into()),
            ship_id: Some("ship-Ouzel".into()),
        })
    );
}

#[test]
fn the_standard_channel_names_stand_in_for_a_record_that_names_none() {
    let aurora = aurora();
    let roster = Roster::new([&aurora]);
    assert_eq!(
        roster.channel("#aurora-starbase"),
        Some(&ChannelKind::Starbase)
    );
    assert_eq!(
        roster.channel("#Aurora-Command"),
        Some(&ChannelKind::Command)
    );
    assert_eq!(roster.channel("#aurora-lark").cloned(), ship("aurora-lark"));
    assert_eq!(
        roster.channel("#aurora-ouzel").cloned(),
        ship("aurora-ouzel")
    );
    for unknown in [
        "#aurora-wren",
        "#aurora-castor",
        "#aurora-admiral",
        "#aurora-fleet-command",
    ] {
        assert_eq!(roster.channel(unknown), None, "{unknown}");
    }
}

#[test]
fn a_recorded_channel_replaces_its_standard_name() {
    let mut lark = agent("Lark", "captain", Some("aurora-lark"), Some("Lattice"));
    lark["shipChannel"] = json!("#lattice");
    let ouzel = agent("Ouzel", "captain", Some("aurora-ouzel"), Some("Plover"));
    let aurora = fleet_with(
        "aurora",
        vec![lark, ouzel],
        json!({
            "starbaseChannel": "#aurora-base", "commandChannel": "#aurora-bridge",
            "ships": [{"id": "ship-Plover", "name": "Plover", "channel": "#plover"}],
        }),
    );
    let roster = Roster::new([&aurora]);
    assert_eq!(roster.channel("#aurora-base"), Some(&ChannelKind::Starbase));
    assert_eq!(
        roster.channel("#aurora-bridge"),
        Some(&ChannelKind::Command)
    );
    assert_eq!(roster.channel("#lattice").cloned(), ship("aurora-lark"));
    assert_eq!(
        roster.channel("#plover").cloned(),
        ship("aurora-ouzel"),
        "the ship's own record"
    );
    for nick in ["aurora-lark", "aurora-ouzel"] {
        assert!(
            roster.agent(nick).is_some_and(|agent| agent.recorded),
            "{nick}"
        );
    }
    for replaced in ["#aurora-starbase", "#aurora-command", "#aurora-lark"] {
        assert_eq!(roster.channel(replaced), None, "{replaced}");
    }
}

#[test]
fn a_nick_or_channel_that_two_roles_claim_is_unknown() {
    let clash = fleet(
        "aurora",
        vec![
            agent("Vireo", "rearAdmiral", Some("aurora-lark"), None),
            agent("Lark", "captain", Some("Aurora-Lark"), Some("Lattice")),
            agent("Mira", "captain", Some("aurora-mira"), Some("Mist")),
        ],
    );
    let roster = Roster::new([&clash]);
    assert_eq!(roster.rank("aurora-lark"), None);
    assert_eq!(roster.rank("aurora-mira"), Some(Rank::Captain));
    let named_like_the_starbase = fleet(
        "aurora",
        vec![agent(
            "Base",
            "captain",
            Some("aurora-starbase"),
            Some("Hull"),
        )],
    );
    assert_eq!(
        Roster::new([&named_like_the_starbase]).channel("#aurora-starbase"),
        None,
        "a ship named like the Starbase is neither"
    );
    let other = fleet(
        "borealis",
        vec![agent(
            "Lark",
            "captain",
            Some("aurora-lark"),
            Some("Lantern"),
        )],
    );
    let aurora = aurora();
    assert_eq!(
        Roster::new([&aurora, &other]).rank("aurora-lark"),
        None,
        "two fleets claim one nick"
    );
}

#[test]
fn a_rank_needs_the_server_s_account_to_be_the_nick() {
    let aurora = aurora();
    let roster = Roster::new([&aurora]);
    assert_eq!(
        roster.verified("aurora-lark", Some("Aurora-Lark")),
        Some(Rank::Captain)
    );
    assert_eq!(roster.verified("aurora-lark", None), None, "no account");
    assert_eq!(
        roster.verified("aurora-lark", Some("mira")),
        None,
        "someone else's account behind the agent's nick"
    );
    assert_eq!(roster.verified("mira", Some("mira")), None, "a person");
}

#[test]
fn a_network_that_serves_no_fleet_knows_no_roles() {
    let roster = Roster::new([]);
    assert_eq!(roster, Roster::default());
    assert_eq!(roster.rank("aurora-lark"), None);
    assert_eq!(roster.channel("#aurora-starbase"), None);
}

#[test]
fn an_unusable_slug_has_no_standard_names_but_keeps_its_agents_and_records() {
    let odd = fleet_with(
        "Not A Slug",
        vec![agent("Lark", "captain", Some("odd-lark"), Some("Lattice"))],
        json!({"commandChannel": "#odd-command"}),
    );
    let roster = Roster::new([&odd]);
    assert_eq!(roster.rank("odd-lark"), Some(Rank::Captain));
    assert_eq!(roster.channel("#odd-command"), Some(&ChannelKind::Command));
    assert_eq!(roster.channel("#Not A Slug-starbase"), None);
}

#[test]
fn ranks_have_their_marks_tones_and_avatars() {
    use subspace_framework::dashboard::Tone;
    use subspace_framework::dashboard::avatar::AgentRank;
    assert_eq!(Rank::Captain.tone(), Some(Tone::Blue));
    assert_eq!(Rank::RearAdmiral.tone(), Some(Tone::Accent));
    assert_eq!(Rank::Crew.tone(), None);
    assert_eq!(
        Rank::Captain.avatar(Default::default()),
        Some(AgentRank::Captain)
    );
    assert_eq!(Rank::Crew.avatar(Default::default()), None);
    assert_eq!(Rank::RearAdmiral.note(Default::default()), "rear admiral");
    let movies = subspace_framework::dashboard::avatar::FleetUniverse::Movies;
    assert_eq!(Rank::RearAdmiral.note(movies), "director");
    assert_eq!(Rank::Captain.note(movies), "actor");
    assert_eq!(Rank::Crew.note(movies), "runner");
    assert_eq!(Rank::Crew.avatar(movies), Some(AgentRank::Crew));
    let business = subspace_framework::dashboard::avatar::FleetUniverse::Business;
    assert_eq!(Rank::RearAdmiral.note(business), "head of engineering");
    assert_eq!(Rank::Captain.note(business), "tech lead");
    assert_eq!(Rank::Crew.note(business), "engineer");
    assert_eq!(Rank::Crew.avatar(business), Some(AgentRank::Crew));
}

#[test]
fn a_fleet_that_two_initiatives_share_keeps_its_roles() {
    let (one, two) = (aurora(), aurora());
    let roster = Roster::new([&one, &two]);
    assert_eq!(roster.rank("aurora-lark"), Some(Rank::Captain));
    assert_eq!(roster.rank("aurora-admiral"), Some(Rank::RearAdmiral));
    assert_eq!(
        roster.channel("#aurora-starbase"),
        Some(&ChannelKind::Starbase)
    );
    assert_eq!(roster.channel("#aurora-lark").cloned(), ship("aurora-lark"));
}

#[test]
fn a_ship_whose_captain_is_ambiguous_is_no_ship_channel() {
    let clash = fleet(
        "aurora",
        vec![
            agent("Vireo", "rearAdmiral", Some("aurora-lark"), None),
            agent("Lark", "captain", Some("aurora-lark"), Some("Lattice")),
        ],
    );
    let roster = Roster::new([&clash]);
    assert_eq!(roster.rank("aurora-lark"), None);
    assert_eq!(
        roster.channel("#aurora-lark"),
        None,
        "no ship for a captain the roster cannot name"
    );
    assert_eq!(
        roster.channel("#aurora-starbase"),
        Some(&ChannelKind::Starbase)
    );
}

mod active;
mod asked;
mod audit;
