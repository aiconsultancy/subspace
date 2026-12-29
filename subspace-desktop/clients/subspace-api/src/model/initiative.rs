//! Initiatives the caller belongs to and the fleets they are assigned to.

use serde::Deserialize;

use super::decision::AgentRank;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct MemberInitiative {
    pub id: String,
    pub name: String,
    pub channels: String,
    #[serde(default)]
    pub access: Option<InitiativeAccess>,
    /// The initiative's primary fleet, when any.
    #[serde(default, rename = "fleetId")]
    pub fleet_id: Option<String>,
    #[serde(default)]
    pub fleet: Option<Fleet>,
    #[serde(rename = "fleetIds")]
    fleet_ids: Option<Vec<String>>,
    #[serde(rename = "effectiveFleetIds")]
    effective_fleet_ids: Option<Vec<String>>,
    #[serde(skip)]
    pub(crate) additional_fleets: Vec<Fleet>,
    #[serde(skip)]
    pub(crate) retry_fleet_ids: Vec<String>,
}

/// Permissions for work in the initiative itself.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InitiativeAccess {
    /// Set from the initiative detail when reading a linked document.
    #[serde(skip)]
    pub archived: bool,
    #[serde(default)]
    pub can_edit_work: bool,
    #[serde(default)]
    can_manage_settings: bool,
    #[serde(default)]
    source: String,
}

impl InitiativeAccess {
    pub fn can_manage_documents(&self) -> bool {
        self.can_edit_work && (self.can_manage_settings || self.source == "owner")
    }
}

impl MemberInitiative {
    pub(crate) fn assigned_fleet_ids(&self) -> &[String] {
        if let Some(ids) = self
            .effective_fleet_ids
            .as_deref()
            .or(self.fleet_ids.as_deref())
        {
            return ids;
        }
        self.fleet
            .as_ref()
            .map(|fleet| &fleet.id)
            .or(self.fleet_id.as_ref())
            .map_or(&[], std::slice::from_ref)
    }

    /// The known fleets assigned to the initiative, including inherited fleets.
    pub fn assigned_fleets(&self) -> impl Iterator<Item = &Fleet> {
        self.fleet
            .iter()
            .chain(&self.additional_fleets)
            .filter(|fleet| self.assigned_fleet_ids().contains(&fleet.id))
    }

    /// An effective assignment can be known before its fleet record loads.
    pub fn includes_fleet(&self, id: &str) -> bool {
        self.assigned_fleet_ids().iter().any(|fleet| fleet == id)
    }
}

/// A fleet: one rear admiral and its captains, the IRC server they use and
/// their standard channels.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Fleet {
    pub id: String,
    #[serde(default)]
    pub slug: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub irc_host: Option<String>,
    #[serde(default)]
    pub irc_port: Option<u16>,
    #[serde(default)]
    pub irc_tls: Option<bool>,
    #[serde(default)]
    pub irc_websocket_url: Option<String>,
    #[serde(default)]
    pub rear_admiral_name: Option<String>,
    #[serde(default)]
    pub captain_names: Vec<String>,
    #[serde(default)]
    pub vm_host: Option<String>,
    /// The fleet's Stargate Fleet API address, when the API records one: an
    /// absolute `https` URL, or `http` on loopback, without a trailing
    /// slash. Never a token: each person saves their own on their machine.
    #[serde(default)]
    pub fleet_api_url: Option<String>,
    /// The fleet’s AgentsView address, when the administrator provides it.
    #[serde(default)]
    pub agents_view_url: Option<String>,
    /// The channel for people, the rear admiral and the captains, when the
    /// fleet records one.
    #[serde(default)]
    pub starbase_channel: Option<String>,
    /// The channel for the rear admiral and its captains, when recorded.
    #[serde(default)]
    pub command_channel: Option<String>,
    /// The fleet's agents in rank and name order.
    #[serde(default)]
    pub agents: Vec<FleetAgent>,
    /// The fleet's ships in name order.
    #[serde(default)]
    pub ships: Vec<FleetShip>,
}

/// One agent of a fleet, as the fleet reports it.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct FleetAgent {
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub name: String,
    pub rank: AgentRank,
    #[serde(default)]
    pub ship_id: Option<String>,
    #[serde(default)]
    pub ship: Option<String>,
    /// The agent's nick on the fleet's IRC server, which the server ties to
    /// the account of the same name. `None` when the API does not know it.
    #[serde(default)]
    pub irc_nick: Option<String>,
    /// The agent's ship channel, when its ship records one.
    #[serde(default)]
    pub ship_channel: Option<String>,
    #[serde(default)]
    pub available: bool,
}

/// One ship of a fleet.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct FleetShip {
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// The ship's channel, when recorded.
    #[serde(default)]
    pub channel: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::{Fleet, FleetAgent};
    use crate::model::AgentRank;

    #[test]
    fn only_a_current_owner_or_administrator_can_manage_initiative_pages() {
        for (source, edit, manage, expected) in [
            ("owner", true, false, true),
            ("organisationAdmin", true, true, true),
            ("organisation", true, true, true),
            ("owner", false, false, false),
            ("inherited", true, false, false),
            ("direct", false, false, false),
        ] {
            let member: super::MemberInitiative = serde_json::from_value(serde_json::json!({
                "id":"i", "name":"Work", "channels":"",
                "access":{"source":source,"canEditWork":edit,"canManageSettings":manage}
            }))
            .unwrap();
            assert_eq!(
                member.access.unwrap().can_manage_documents(),
                expected,
                "{source}"
            );
        }
    }

    #[test]
    fn a_fleet_reports_its_agents_nicks_ships_and_standard_channels() {
        let fleet: Fleet = serde_json::from_value(serde_json::json!({
            "id": "fleet-aurora", "slug": "aurora", "name": "Aurora",
            "starbaseChannel": "#aurora-starbase", "commandChannel": null,
            "agents": [
                {"userId": "u1", "name": "Vireo", "rank": "rearAdmiral", "shipId": null,
                 "ship": null, "ircNick": "aurora-admiral", "shipChannel": null,
                 "available": true},
                {"userId": "u2", "name": "Lark", "rank": "captain", "shipId": "s1",
                 "ship": "Lattice", "ircNick": null, "shipChannel": "#aurora-lark",
                 "available": false},
                {"userId": "u3", "name": "Wren", "rank": "somethingNew"}
            ],
            "ships": [{"id": "s1", "name": "Lattice", "channel": "#aurora-lark"}]
        }))
        .unwrap();
        assert_eq!(fleet.starbase_channel.as_deref(), Some("#aurora-starbase"));
        assert_eq!(fleet.command_channel, None);
        let ranks: Vec<AgentRank> = fleet.agents.iter().map(|agent| agent.rank).collect();
        assert_eq!(
            ranks,
            [AgentRank::RearAdmiral, AgentRank::Captain, AgentRank::Other]
        );
        let FleetAgent {
            irc_nick,
            ship_channel,
            ..
        } = &fleet.agents[1];
        assert_eq!(
            (irc_nick, ship_channel.as_deref()),
            (&None, Some("#aurora-lark"))
        );
        assert_eq!(fleet.ships[0].channel.as_deref(), Some("#aurora-lark"));
        let legacy: Fleet = serde_json::from_value(serde_json::json!({"id": "old"})).unwrap();
        assert!(legacy.agents.is_empty() && legacy.ships.is_empty());
        assert_eq!(legacy.fleet_api_url, None);
        let addressed: Fleet = serde_json::from_value(serde_json::json!({
            "id": "aurora", "fleetApiUrl": "https://fleet.example.com"
        }))
        .unwrap();
        assert_eq!(
            addressed.fleet_api_url.as_deref(),
            Some("https://fleet.example.com")
        );
    }
}
