//! Fleet-specific web services selected by the existing initiative catalogue.

use std::{collections::BTreeMap, sync::OnceLock};

use serde::Deserialize;
use subspace_api_client::initiatives::Catalog;
use url::Url;

#[derive(Clone, Copy)]
pub enum Service {
    AgentsView,
    CliProxyApi,
    Previews,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sites {
    agentsview: Option<String>,
    cli_proxy_api: Option<String>,
    #[serde(default)]
    cli_proxy_session: bool,
    previews: Option<String>,
}

const MAX_FLEET_ID_BYTES: usize = 128;

static FLEETS: OnceLock<BTreeMap<String, Sites>> = OnceLock::new();

impl Sites {
    fn url(&self, service: Service) -> Option<&str> {
        match service {
            Service::AgentsView => self.agentsview.as_deref(),
            Service::CliProxyApi => self.cli_proxy_api.as_deref(),
            Service::Previews => self.previews.as_deref(),
        }
    }
}

impl Service {
    pub fn id(self) -> &'static str {
        match self {
            Self::AgentsView => "agentsview",
            Self::CliProxyApi => "fleet-cliproxyapi",
            Self::Previews => "fleet-previews",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Self::AgentsView => "AgentsView",
            Self::CliProxyApi => "CLIProxyAPI",
            Self::Previews => "Previews",
        }
    }

    pub fn available(self) -> bool {
        FLEETS
            .get()
            .is_some_and(|fleets| fleets.values().any(|sites| sites.url(self).is_some()))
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
        matches!(self, Self::CliProxyApi)
            && FLEETS
                .get()
                .and_then(|fleets| fleets.get(fleet))
                .is_some_and(|sites| sites.cli_proxy_session)
    }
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
    for (fleet, sites) in &fleets {
        validate(fleet, sites)?;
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
    for service in [Service::AgentsView, Service::CliProxyApi, Service::Previews] {
        if let Some(address) = sites.url(service) {
            validate_address(address)?;
        }
    }
    Ok(())
}

fn validate_address(address: &str) -> Result<(), &'static str> {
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
    Ok(())
}
