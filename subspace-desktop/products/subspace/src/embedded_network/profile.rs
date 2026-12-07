//! Profile fields, exact service authorities and persistent coordinator routes.
use std::collections::{BTreeMap, BTreeSet};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use url::Url;

use super::state::{create_private_directory, enrolment_key, state_path};

const KEY_FILE: &str = "embedded-network.key";
const MAX_NETWORKS: usize = 16;
const MAX_DESTINATIONS: usize = 64;
const HTTPS_PORT: u16 = 443;
const IRC_TLS_PORT: u16 = 6697;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Settings {
    control_url: String,
    pub(super) control_ca_pem: Option<String>,
    pub(super) api_ca_pem: Option<String>,
    pub(super) irc_ca_pem: Option<String>,
    pub(super) owner_invite_file: Option<String>,
    #[serde(default)]
    pub(super) headscale_service_auth: Vec<String>,
    api_address: IpAddr,
    pub(super) irc_host: String,
    pub(super) irc_port: u16,
    irc_address: IpAddr,
    #[serde(default)]
    operator_https: BTreeMap<String, IpAddr>,
    #[serde(default)]
    additional_irc: BTreeMap<String, IpAddr>,
    #[serde(default)]
    additional_networks: Vec<NetworkSettings>,
    #[serde(default)]
    pub(super) fleet_sites: BTreeMap<String, subspace_web_board::fleet_sites::Sites>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NetworkSettings {
    control_url: String,
    #[serde(default)]
    irc: BTreeMap<String, IpAddr>,
    #[serde(default)]
    operator_https: BTreeMap<String, IpAddr>,
}

#[derive(Serialize)]
pub(super) struct Network {
    pub(super) control_url: String,
    pub(super) state_dir: PathBuf,
    pub(super) auth_key: String,
    pub(super) auth_key_file: Option<PathBuf>,
    pub(super) targets: BTreeMap<String, SocketAddr>,
}

struct NetworkPlan {
    control: Url,
    state_dir: PathBuf,
    key_path: PathBuf,
    targets: BTreeMap<String, SocketAddr>,
}

#[derive(Default)]
pub(super) struct Destinations {
    used: BTreeSet<String>,
    pub(super) irc: Vec<(String, u16)>,
    pub(super) operator_origins: BTreeSet<String>,
    pub(super) operator_authorities: Vec<String>,
}

impl Settings {
    pub(super) fn prepare(
        self,
        profile: &Path,
        api: &Url,
    ) -> Result<(Network, Vec<Network>, Destinations), String> {
        let (primary, additional, destinations) = self.routes(profile, api)?;
        let primary = primary.open()?;
        let additional = additional
            .into_iter()
            .map(NetworkPlan::open)
            .collect::<Result<_, _>>()?;
        Ok((primary, additional, destinations))
    }

    pub(super) fn validate(self, api: &Url) -> Result<(), String> {
        self.routes(Path::new(""), api).map(drop)
    }

    fn routes(
        self,
        profile: &Path,
        api: &Url,
    ) -> Result<(NetworkPlan, Vec<NetworkPlan>, Destinations), String> {
        let mut destinations = Destinations::default();
        let api_host = api.host().ok_or("The API address needs a hostname.")?;
        let api_port = api
            .port_or_known_default()
            .ok_or("The API address needs a port.")?;
        let mut targets = BTreeMap::new();
        destinations.add(
            &mut targets,
            &api_host.to_string(),
            api_port,
            self.api_address,
        )?;
        destinations.add_irc(
            &mut targets,
            &self.irc_host,
            self.irc_port,
            self.irc_address,
        )?;
        destinations.extend(&mut targets, self.additional_irc, self.operator_https)?;

        if self.additional_networks.len() >= MAX_NETWORKS {
            return Err("Configure no more than sixteen Headscale networks.".into());
        }
        let primary = plan_network(
            profile,
            &self.control_url,
            targets,
            Some(profile.join(KEY_FILE)),
        )?;
        let mut configured = BTreeSet::from([primary.state_dir.clone()]);
        let mut networks = Vec::new();
        for settings in self.additional_networks {
            let mut targets = BTreeMap::new();
            destinations.extend(&mut targets, settings.irc, settings.operator_https)?;
            if targets.is_empty() {
                return Err("Each Headscale network needs a private service.".into());
            }
            let network = plan_network(profile, &settings.control_url, targets, None)?;
            if !configured.insert(network.state_dir.clone()) {
                return Err("Put each coordinator's service origins in one network.".into());
            }
            networks.push(network);
        }
        if destinations.used.len() > MAX_DESTINATIONS {
            return Err("Configure no more than sixty-four private service addresses.".into());
        }
        Ok((primary, networks, destinations))
    }
}

fn plan_network(
    profile: &Path,
    control_url: &str,
    targets: BTreeMap<String, SocketAddr>,
    primary_key: Option<PathBuf>,
) -> Result<NetworkPlan, String> {
    let control = Url::parse(control_url).map_err(|_| "Invalid Headscale address.")?;
    let state_dir = state_path(profile, &control)?;
    let key_path = primary_key.unwrap_or_else(|| state_dir.join(KEY_FILE));
    Ok(NetworkPlan {
        control,
        state_dir,
        key_path,
        targets,
    })
}

impl NetworkPlan {
    fn open(self) -> Result<Network, String> {
        let Self {
            control,
            state_dir,
            key_path,
            targets,
        } = self;
        create_private_directory(&state_dir)?;
        let key = enrolment_key(&key_path)?;
        Ok(Network {
            control_url: control.to_string(),
            state_dir,
            auth_key_file: key.as_ref().map(|_| key_path),
            auth_key: key.unwrap_or_default(),
            targets,
        })
    }
}

impl Destinations {
    fn extend(
        &mut self,
        targets: &mut BTreeMap<String, SocketAddr>,
        irc: BTreeMap<String, IpAddr>,
        https: BTreeMap<String, IpAddr>,
    ) -> Result<(), String> {
        for (endpoint, address) in irc {
            let (host, port) = irc_endpoint(&endpoint)?;
            self.add_irc(targets, &host, port, address)?;
        }
        for (origin, address) in https {
            let url = operator_url(&origin)?;
            let host = url
                .host_str()
                .ok_or("The operator origin needs a hostname.")?;
            let authority = self.add(targets, host, HTTPS_PORT, address)?;
            self.operator_origins
                .insert(url.origin().ascii_serialization());
            self.operator_authorities.push(authority);
        }
        Ok(())
    }

    fn add_irc(
        &mut self,
        targets: &mut BTreeMap<String, SocketAddr>,
        host: &str,
        port: u16,
        address: IpAddr,
    ) -> Result<(), String> {
        let host = url::Host::parse(host.trim_end_matches('.'))
            .map_err(|_| "The IRC network needs a valid hostname.")?
            .to_string();
        self.add(targets, &host, port, address)?;
        self.irc.push((host, port));
        Ok(())
    }

    fn add(
        &mut self,
        targets: &mut BTreeMap<String, SocketAddr>,
        host: &str,
        port: u16,
        address: IpAddr,
    ) -> Result<String, String> {
        if port == 0 {
            return Err("A private service needs a valid TLS port.".into());
        }
        let authority = format!("{host}:{port}");
        if !self.used.insert(authority.clone()) {
            return Err(
                "A private service address must belong to exactly one Headscale network.".into(),
            );
        }
        targets.insert(authority.clone(), SocketAddr::new(address, port));
        Ok(authority)
    }
}

fn irc_endpoint(endpoint: &str) -> Result<(String, u16), String> {
    let error = || "Use a TLS IRC address such as ircs://irc.example.com:6697.".to_owned();
    let url = Url::parse(endpoint).map_err(|_| error())?;
    if url.scheme() != "ircs"
        || !url.username().is_empty()
        || url.password().is_some()
        || !matches!(url.path(), "" | "/")
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(error());
    }
    let host = url.host().ok_or_else(error)?;
    Ok((host.to_string(), url.port().unwrap_or(IRC_TLS_PORT)))
}

pub(super) fn operator_url(origin: &str) -> Result<Url, String> {
    let error =
        || "Use an HTTPS operator origin without credentials, a custom port, or a path.".to_owned();
    let url = Url::parse(origin).map_err(|_| error())?;
    if url.scheme() != "https"
        || !matches!(url.host(), Some(url::Host::Domain(_)))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port_or_known_default() != Some(HTTPS_PORT)
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(error());
    }
    Ok(url)
}

#[cfg(test)]
mod tests;
