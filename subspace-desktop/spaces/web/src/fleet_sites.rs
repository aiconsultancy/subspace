//! Private fleet service routes from the profile and the initiative catalogue.

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::OnceLock,
};

use serde::Deserialize;
#[cfg(any(target_os = "macos", all(windows, feature = "agentsview")))]
use subspace_api_client::initiatives::Catalog;
#[cfg(any(test, target_os = "macos", all(windows, feature = "agentsview")))]
use subspace_api_client::model::Fleet;
use url::Url;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Service {
    AgentsView,
    CliProxyApi,
    Previews,
    OfficerCode,
}

#[cfg(any(test, target_os = "macos", all(windows, feature = "agentsview")))]
pub(crate) struct FleetSite {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) address: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Officer {
    pub(crate) name: String,
    pub(crate) url: String,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sites {
    agentsview: Option<String>,
    cli_proxy_api: Option<String>,
    #[serde(default)]
    cli_proxy_session: bool,
    previews: Option<String>,
    #[serde(default)]
    officer_code: BTreeMap<String, Officer>,
}

const MAX_FLEET_ID_BYTES: usize = 128;
const MAX_OFFICERS: usize = 19;
const MAX_OFFICER_ID_BYTES: usize = 20;
// The fleet installer limits display names to 100 Unicode characters.
const MAX_OFFICER_NAME_CHARS: usize = 100;

static FLEETS: OnceLock<BTreeMap<String, Sites>> = OnceLock::new();

impl Sites {
    fn url(&self, service: Service) -> Option<&str> {
        match service {
            Service::AgentsView => self.agentsview.as_deref(),
            Service::CliProxyApi => self.cli_proxy_api.as_deref(),
            Service::Previews => self.previews.as_deref(),
            Service::OfficerCode => None,
        }
    }
}

impl Service {
    pub fn id(self) -> &'static str {
        self.identity().0
    }

    pub fn title(self) -> &'static str {
        self.identity().1
    }

    fn identity(self) -> (&'static str, &'static str) {
        const IDENTITIES: [(&str, &str); 4] = [
            ("agentsview", "AgentsView"),
            ("fleet-cliproxyapi", "CLIProxyAPI"),
            ("fleet-previews", "Previews"),
            ("officer-code", "OpenCode"),
        ];
        IDENTITIES[self as usize]
    }

    pub fn available(self) -> bool {
        FLEETS.get().is_some_and(|fleets| {
            fleets.values().any(|sites| match self {
                Self::OfficerCode => !sites.officer_code.is_empty(),
                _ => sites.url(self).is_some(),
            })
        })
    }

    #[cfg(any(target_os = "macos", all(windows, feature = "agentsview")))]
    pub(crate) fn selected(self, catalogue: &Catalog) -> Option<&str> {
        let selected = catalogue.selected()?;
        let fleet = selected.fleet_id.as_deref()?;
        if let Some(address) = FLEETS
            .get()
            .and_then(|fleets| fleets.get(fleet))
            .and_then(|sites| sites.url(self))
        {
            return Some(address);
        }
        match self {
            Self::AgentsView => selected.fleet.as_ref()?.agents_view_url.as_deref(),
            _ => None,
        }
    }

    #[cfg(any(target_os = "macos", all(windows, feature = "agentsview")))]
    pub(crate) fn operator_choices(self, catalogue: &Catalog) -> Vec<FleetSite> {
        let Some(initiative) = catalogue.selected() else {
            return Vec::new();
        };
        self.choices(initiative.assigned_fleets(), FLEETS.get())
    }

    #[cfg(any(test, target_os = "macos", all(windows, feature = "agentsview")))]
    fn choices<'a>(
        self,
        fleets: impl Iterator<Item = &'a Fleet>,
        sites: Option<&BTreeMap<String, Sites>>,
    ) -> Vec<FleetSite> {
        let mut choices: Vec<_> = fleets
            .filter_map(|fleet| {
                let address = sites
                    .and_then(|sites| sites.get(&fleet.id))
                    .and_then(|sites| sites.url(self))
                    .or(match self {
                        Self::AgentsView => fleet.agents_view_url.as_deref(),
                        Self::CliProxyApi | Self::Previews | Self::OfficerCode => None,
                    })?;
                let name = [&fleet.name, &fleet.slug, &fleet.id]
                    .into_iter()
                    .find(|name| !name.trim().is_empty())?;
                Some(FleetSite {
                    id: fleet.id.clone(),
                    name: name.clone(),
                    address: address.to_owned(),
                })
            })
            .collect();
        choices.sort_by(|left, right| left.name.cmp(&right.name).then(left.id.cmp(&right.id)));
        choices
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn managed(self, fleet: &str) -> bool {
        FLEETS
            .get()
            .and_then(|fleets| fleets.get(fleet))
            .is_some_and(|sites| match self {
                Self::CliProxyApi => sites.cli_proxy_session,
                Self::OfficerCode => !sites.officer_code.is_empty(),
                _ => false,
            })
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn officer_fleets()
-> impl Iterator<Item = (&'static str, &'static str, &'static Officer)> {
    FLEETS
        .get()
        .into_iter()
        .flatten()
        .filter_map(|(fleet, sites)| {
            let (id, officer) = sites.officer_code.first_key_value()?;
            Some((fleet.as_str(), id.as_str(), officer))
        })
}

#[cfg(target_os = "macos")]
pub(crate) fn officers(fleet: &str) -> Option<&'static BTreeMap<String, Officer>> {
    Some(&FLEETS.get()?.get(fleet)?.officer_code).filter(|officers| !officers.is_empty())
}

pub(crate) fn follows_fleet() -> bool {
    FLEETS.get().is_some() || subspace_client_fleet::configured_operator_proxy().is_some()
}

/// Installs fleet service addresses after the product configures its transport.
/// When an embedded transport is present, only its exact configured origins can be used.
pub fn configure(fleets: BTreeMap<String, Sites>) -> Result<(), &'static str> {
    if fleets.is_empty() {
        return Ok(());
    }
    let mut officer_origins = BTreeSet::new();
    for (fleet, sites) in &fleets {
        validate(fleet, sites)?;
        for officer in sites.officer_code.values() {
            let url = validate_address(&officer.url)?;
            if url.path() != "/" || !officer_origins.insert(url.origin().ascii_serialization()) {
                return Err("Each OfficerCode officer needs a distinct HTTPS origin.");
            }
        }
    }
    FLEETS
        .set(fleets)
        .map_err(|_| "Private fleet services are already configured.")
}

fn validate(fleet: &str, sites: &Sites) -> Result<(), &'static str> {
    if fleet.is_empty() || fleet.len() > MAX_FLEET_ID_BYTES {
        return Err("Invalid fleet identifier in the private service settings.");
    }
    if sites.cli_proxy_session && sites.cli_proxy_api.is_none() {
        return Err("A CLIProxyAPI session requires a panel URL.");
    }
    if !valid_roster(&sites.officer_code) {
        return Err("Invalid officer roster in the private fleet service settings.");
    }
    for service in [Service::AgentsView, Service::CliProxyApi, Service::Previews] {
        if let Some(address) = sites.url(service) {
            validate_address(address)?;
        }
    }
    Ok(())
}

fn valid_roster(roster: &BTreeMap<String, Officer>) -> bool {
    roster.len() <= MAX_OFFICERS
        && roster.iter().all(|(id, officer)| {
            !id.is_empty()
                && id.len() <= MAX_OFFICER_ID_BYTES
                && !officer.name.trim().is_empty()
                && officer.name.chars().count() <= MAX_OFFICER_NAME_CHARS
        })
}

fn validate_address(address: &str) -> Result<Url, &'static str> {
    let url = Url::parse(address).map_err(|_| "Invalid private fleet service URL.")?;
    let valid = url.scheme() == "https"
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    if !valid {
        return Err(
            "Private fleet services must use HTTPS without credentials, a query or a fragment.",
        );
    }
    if subspace_client_fleet::configured_operator_proxy().is_some()
        && subspace_client_fleet::operator_proxy(&url).is_none()
    {
        return Err("Every fleet service needs a configured Headscale HTTPS origin.");
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::{Officer, Service, Sites, valid_roster};
    use serde_json::{from_value, json};
    use std::collections::BTreeMap;
    use subspace_api_client::model::MemberInitiative;

    #[test]
    fn operator_spaces_offer_only_assigned_fleets_that_have_the_service() {
        let initiative: MemberInitiative = from_value(json!({
            "id": "initiative",
            "name": "Initiative",
            "channels": "#initiative",
            "fleetId": "primary",
            "fleet": { "id": "primary", "name": "Primary" },
            "fleetIds": ["primary", "secondary", "other"],
        }))
        .unwrap();
        let extra = [
            from_value(json!({
                "id": "secondary", "name": "Secondary",
                "agentsViewUrl": "https://sessions.secondary.example.com/"
            }))
            .unwrap(),
            from_value(json!({ "id": "other", "name": "Other" })).unwrap(),
        ];
        let sites: BTreeMap<String, Sites> = from_value(json!({
            "primary": {
                "agentsview": "https://sessions.primary.example.com/",
                "cli_proxy_api": "https://proxy.primary.example.com/"
            },
            "secondary": { "cli_proxy_api": "https://proxy.secondary.example.com/" },
            "unassigned": { "cli_proxy_api": "https://proxy.unassigned.example.com/" }
        }))
        .unwrap();
        let fleets = initiative.fleet.iter().chain(&extra);
        let cli = Service::CliProxyApi.choices(fleets.clone(), Some(&sites));
        let agents = Service::AgentsView.choices(fleets, Some(&sites));
        assert_eq!(
            cli.iter()
                .map(|fleet| fleet.id.as_str())
                .collect::<Vec<_>>(),
            ["primary", "secondary"]
        );
        assert_eq!(
            agents
                .iter()
                .map(|fleet| fleet.address.as_str())
                .collect::<Vec<_>>(),
            [
                "https://sessions.primary.example.com/",
                "https://sessions.secondary.example.com/",
            ]
        );
    }

    #[test]
    fn officer_names_follow_the_installers_character_limit() {
        let mut roster = BTreeMap::from([(
            "maple".into(),
            Officer {
                name: "航".repeat(100),
                url: "https://maple.code.example.com".into(),
            },
        )]);
        assert!(valid_roster(&roster));
        roster.get_mut("maple").unwrap().name.push('航');
        assert!(!valid_roster(&roster));
    }
}
