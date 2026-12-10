//! The channels an initiative's autojoin names.

use std::collections::{BTreeMap, HashSet};

use subspace_api_client::model::{Fleet, MemberInitiative};
use subspace_client_irc::{BufferKey, ConnectionStatus, NetworkConfig, NetworkId, Target};
use subspace_irc_core::endpoint::Endpoint;

use super::network_for;
use crate::state::IrcState;

pub(crate) const ORG_HQ: &str = "#org-hq";

const MAX_CHANNEL_BYTES: usize = 200;

/// Route each fleet's recorded channels to its server. The initiative's
/// own channels keep the route supplied by the existing API contract.
pub(super) fn autojoin(
    initiative: &MemberInitiative,
    networks: &[NetworkConfig],
    primary: Option<&NetworkId>,
    loopback: bool,
) -> BTreeMap<NetworkId, Vec<String>> {
    let mut plan: BTreeMap<_, Vec<_>> = BTreeMap::new();
    for fleet in initiative.assigned_fleets() {
        if let Some(network) = Endpoint::from_fleet(fleet)
            .and_then(|endpoint| network_for(networks, &endpoint, loopback))
        {
            plan.entry(network)
                .or_default()
                .extend(fleet_channels(fleet));
        }
    }
    if let Some(primary) = primary {
        plan.entry(primary.clone())
            .or_default()
            .push(&initiative.channels);
    }
    plan.into_iter()
        .map(|(network, channels)| (network, channel_names(&channels.join(","))))
        .filter(|(network, channels)| Some(network) == primary || !channels.is_empty())
        .collect()
}

/// Prefer an already joined channel, then a connected server. Keep the
/// plan's order within each so the fallback is stable through refreshes.
pub(super) fn available_channel(
    plan: &BTreeMap<NetworkId, Vec<String>>,
    state: &IrcState,
) -> Option<BufferKey> {
    plan.iter()
        .flat_map(|(network, channels)| {
            channels.iter().map(|name| BufferKey {
                network: network.clone(),
                target: Target::Channel(name.clone()),
            })
        })
        .min_by_key(|key| {
            let joined = state.buffer(key).is_some_and(|buffer| buffer.joined);
            let connected = state.network(&key.network).is_some_and(|network| {
                matches!(network.status, ConnectionStatus::Connected { .. })
            });
            (!joined, !connected)
        })
}

fn fleet_channels(fleet: &Fleet) -> impl Iterator<Item = &str> {
    [
        fleet.starbase_channel.as_deref(),
        fleet.command_channel.as_deref(),
    ]
    .into_iter()
    .flatten()
    .chain(
        fleet
            .ships
            .iter()
            .filter_map(|ship| ship.channel.as_deref()),
    )
    .chain(
        fleet
            .agents
            .iter()
            .filter_map(|agent| agent.ship_channel.as_deref()),
    )
}

/// A locally configured HQ stays joined while its network follows an initiative.
pub(super) fn keep_org_hq(channels: &mut Vec<String>, local: &[String]) {
    if local.iter().any(|entry| is_org_hq(entry)) && !channels.iter().any(|entry| is_org_hq(entry))
    {
        channels.push(ORG_HQ.into());
    }
}

pub(crate) fn is_org_hq(entry: &str) -> bool {
    entry
        .split_whitespace()
        .next()
        .is_some_and(|name| name.eq_ignore_ascii_case(ORG_HQ))
}

/// The channel to show when `initiative` is chosen: its own first channel,
/// so two initiatives of one fleet each land in their own place; else its
/// fleet's recorded Starbase; else the first channel it joins.
pub(super) fn focus_channel(initiative: &MemberInitiative) -> Option<String> {
    channel_names(&initiative.channels)
        .into_iter()
        .next()
        .or_else(|| {
            let fleet = initiative
                .fleet
                .as_ref()
                .filter(|fleet| initiative.includes_fleet(&fleet.id))?;
            channel_names(&fleet_channels(fleet).collect::<Vec<_>>().join(","))
                .into_iter()
                .next()
        })
}

/// A JOIN accepts a single channel token. Store and show the first spelling,
/// with the same ASCII case-insensitive comparison as registration.
pub(crate) fn channel_names(text: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    text.split(',')
        .flat_map(|entry| {
            let names = entry
                .trim()
                .split([' ', '\t'])
                .filter(|name| !name.is_empty());
            names
                .clone()
                .all(valid_channel)
                .then_some(names)
                .into_iter()
                .flatten()
        })
        .filter(|name| seen.insert(name.to_ascii_lowercase()))
        .map(str::to_owned)
        .collect()
}

fn valid_channel(name: &str) -> bool {
    // Leave room on the 512-byte IRC line for the JOIN command.
    (2..=MAX_CHANNEL_BYTES).contains(&name.len())
        && name.starts_with(['#', '&', '+', '!'])
        && !name.contains(|c: char| c.is_whitespace() || c.is_control() || c == ':')
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde_json::json;
    use subspace_api_client::model::MemberInitiative;
    use subspace_client_irc::{ConnectionStatus, Event, NetworkId};

    use super::{autojoin, available_channel, focus_channel, keep_org_hq};
    use crate::{fixtures, state::IrcState};

    fn initiative(channels: &str, fleet: serde_json::Value) -> MemberInitiative {
        serde_json::from_value(json!({
            "id": "one", "name": "One", "channels": channels, "fleetId": "aurora", "fleet": fleet
        }))
        .unwrap()
    }

    #[test]
    fn a_channel_less_fleet_keeps_configured_joins_on_its_server() {
        let primary = fixtures::config();
        let mut secondary = primary.clone();
        secondary.id = NetworkId("secondary".into());
        secondary.port += 1;
        let item = initiative(
            "#work",
            json!({"id": "aurora", "ircHost": secondary.host, "ircPort": secondary.port}),
        );
        let primary_id = primary.id.clone();
        let plan = autojoin(&item, &[primary, secondary], Some(&primary_id), true);
        assert_eq!(plan, BTreeMap::from([(primary_id, vec!["#work".into()])]));
    }

    #[test]
    fn fallback_focus_prefers_a_connected_network() {
        let first = fixtures::config();
        let mut second = first.clone();
        second.id = NetworkId("secondary".into());
        let second_id = second.id.clone();
        let plan = BTreeMap::from([
            (first.id.clone(), vec!["#first".into()]),
            (second_id.clone(), vec!["#second".into()]),
        ]);
        assert_eq!(plan.keys().next(), Some(&first.id));
        let mut state = IrcState::new(&[first, second], Vec::new());
        state.apply(
            Event::Status {
                network: second_id.clone(),
                status: ConnectionStatus::Connected {
                    nick: "test".into(),
                },
            },
            fixtures::at(1),
        );
        assert_eq!(available_channel(&plan, &state).unwrap().network, second_id);
    }

    #[test]
    fn only_a_configured_hq_is_kept_on_initiative_switch() {
        let mut channels = vec!["#work".into()];
        keep_org_hq(&mut channels, &["#local".into()]);
        assert_eq!(channels, ["#work"]);
        keep_org_hq(&mut channels, &["#ORG-HQ".into()]);
        keep_org_hq(&mut channels, &["#org-hq".into()]);
        assert_eq!(channels, ["#work", "#org-hq"]);
    }

    #[test]
    fn choosing_an_initiative_shows_its_own_first_channel_else_the_starbase() {
        let fleet = json!({"id": "aurora", "slug": "aurora",
                           "starbaseChannel": "#aurora-starbase", "commandChannel": "#aurora-command"});
        assert_eq!(
            focus_channel(&initiative("#aurora-nav #aurora-map", fleet.clone())).as_deref(),
            Some("#aurora-nav"),
            "its own, not the fleet's first"
        );
        assert_eq!(
            focus_channel(&initiative("#aurora-relay", fleet.clone())).as_deref(),
            Some("#aurora-relay"),
            "a second initiative of the fleet lands in its own place"
        );
        assert_eq!(
            focus_channel(&initiative("", fleet)).as_deref(),
            Some("#aurora-starbase")
        );
        let command_only =
            json!({"id": "aurora", "slug": "aurora", "commandChannel": "#aurora-command"});
        assert_eq!(
            focus_channel(&initiative("", command_only)).as_deref(),
            Some("#aurora-command"),
            "without a Starbase, the first channel it joins"
        );
        let bare = json!({"id": "aurora", "slug": "aurora"});
        assert_eq!(
            focus_channel(&initiative("", bare)),
            None,
            "nothing to show"
        );
    }
}
