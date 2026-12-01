//! Fleet-specific web services selected by the existing initiative catalogue.

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::OnceLock,
};

use serde::Deserialize;
use subspace_api_client::initiatives::Catalog;
use url::Url;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Service {
    AgentsView,
    CliProxyApi,
    Previews,
    OfficerCode,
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
            ("officer-code", "OfficerCode"),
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
    use super::{Officer, valid_roster};
    use std::collections::BTreeMap;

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
