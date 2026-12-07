//! Starts the app-owned private-network transport when a profile opts into it.
mod helper;
mod profile;
mod state;

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use url::Url;

use crate::launch::Failure;
use profile::{Destinations, Settings, operator_url};

const SETTINGS_FILE: &str = "embedded-network.json";

/// Checks the routes without creating network state or reading keys.
pub(crate) fn valid_settings(contents: &[u8], api: &Url) -> bool {
    let Ok(settings) = serde_json::from_slice::<Settings>(contents) else {
        return false;
    };
    FleetConnection::from(&settings).is_ok() && settings.validate(api).is_ok()
}

pub(crate) struct EmbeddedNetwork {
    _running: helper::Running,
    pub(crate) owner_invite_file: Option<String>,
    pub(crate) primary_irc: (String, u16),
}

struct FleetConnection {
    control_ca_pem: Option<String>,
    api_ca_pem: Option<String>,
    irc_ca_pem: Option<String>,
    owner_invite_file: Option<String>,
    primary_irc: (String, u16),
    headscale_auth: BTreeSet<String>,
}

impl FleetConnection {
    fn from(settings: &Settings) -> Result<Self, String> {
        let headscale_auth = settings
            .headscale_service_auth
            .iter()
            .map(|origin| operator_url(origin).map(|url| url.origin().ascii_serialization()))
            .collect::<Result<BTreeSet<_>, _>>()?;
        Ok(Self {
            control_ca_pem: settings.control_ca_pem.clone(),
            api_ca_pem: settings.api_ca_pem.clone(),
            irc_ca_pem: settings.irc_ca_pem.clone(),
            owner_invite_file: settings.owner_invite_file.clone(),
            primary_irc: (settings.irc_host.clone(), settings.irc_port),
            headscale_auth,
        })
    }

    fn configure(
        &self,
        ready: &helper::Ready,
        destinations: Destinations,
        _running: &helper::Running,
    ) -> Result<(), String> {
        let irc_ca = self
            .irc_ca_pem
            .as_deref()
            .map(|pem| (self.primary_irc.0.as_str(), self.primary_irc.1, pem));
        #[cfg(target_os = "macos")]
        let private_browser = !destinations.operator_origins.is_empty();
        subspace_api_client::configure_embedded_proxy_with_ca(
            ready.address,
            &ready.password,
            self.api_ca_pem.as_deref(),
        )
        .map_err(|_| "Could not configure private API access.")?;
        subspace_client_irc::configure_embedded_proxy_with_ca(
            ready.address,
            &ready.password,
            destinations.irc,
            irc_ca,
        )
        .map_err(|_| "Could not configure private IRC access.")?;
        subspace_client_fleet::configure_operator_proxy(
            ready.address,
            ready.password.clone(),
            destinations.operator_origins,
            self.headscale_auth.clone(),
            crate::identity::uses_pairing(),
        )
        .map_err(|_| "Could not configure private operator HTTPS access.")?;
        #[cfg(target_os = "macos")]
        if private_browser {
            helper::configure_browser(_running)?;
        }
        Ok(())
    }
}

pub(crate) fn start(connection_file: Option<&Path>) -> Result<Option<EmbeddedNetwork>, Failure> {
    let Some(profile) = connection_file.and_then(Path::parent) else {
        return Ok(None);
    };
    let path = profile.join(SETTINGS_FILE);
    let contents = match fs::read(&path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            read_native_fleet_sites(profile)?;
            return Ok(None);
        }
        Err(_) => {
            return Err(Failure::HeadscaleStartup(
                path,
                "The network settings cannot be read.".into(),
            ));
        }
    };
    start_with(profile, &contents)
        .map(Some)
        .map_err(|message| Failure::HeadscaleStartup(path, message))
}

fn start_with(profile: &Path, contents: &[u8]) -> Result<EmbeddedNetwork, String> {
    let mut settings: Settings =
        serde_json::from_slice(contents).map_err(|_| "Invalid embedded network settings.")?;
    let api = api_origin()?;
    let fleet_sites = std::mem::take(&mut settings.fleet_sites);
    let connection = FleetConnection::from(&settings)?;
    let (primary, networks, destinations) = settings.prepare(profile, &api)?;
    let initial = serde_json::json!({
        "control_url": primary.control_url,
        "control_ca_pem": connection.control_ca_pem,
        "state_dir": primary.state_dir,
        "auth_key": primary.auth_key,
        "auth_key_file": primary.auth_key_file,
        "targets": primary.targets,
        "networks": networks,
        "operator_authorities": destinations.operator_authorities,
    });
    let (running, ready) = helper::start(&initial)?;
    connection.configure(&ready, destinations, &running)?;
    subspace_web_board::fleet_sites::configure(fleet_sites)?;
    Ok(EmbeddedNetwork {
        _running: running,
        owner_invite_file: connection.owner_invite_file,
        primary_irc: connection.primary_irc,
    })
}

fn api_origin() -> Result<Url, String> {
    subspace_api_client::configured_api_origin()
        .and_then(|value| Url::parse(value).ok())
        .filter(|url| url.scheme() == "https")
        .ok_or_else(|| "Embedded networking requires a Subspace HTTPS API address.".into())
}

pub(crate) fn read_native_fleet_sites(profile: &Path) -> Result<(), Failure> {
    let file = profile.join("fleet-sites.json");
    let fail = |message: &str| Failure::File(file.clone(), message.into());
    let contents = match fs::read(&file) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(fail("The private fleet service settings cannot be read.")),
    };
    let fleets = serde_json::from_slice(&contents)
        .map_err(|_| fail("Invalid private fleet service settings."))?;
    subspace_web_board::fleet_sites::configure(fleets).map_err(fail)
}
