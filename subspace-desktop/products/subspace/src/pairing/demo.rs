//! The installed demo's packaged Desktop smoke check.
use std::time::Duration;

use serde_json::json;
use subspace_api_client::Client;

const IRC_CHECK_TIMEOUT: Duration = Duration::from_secs(35);
const IRC_CHECK_POLL: Duration = Duration::from_millis(50);

pub(crate) fn check(
    network: Option<&crate::embedded_network::EmbeddedNetwork>,
) -> Result<(), String> {
    if !crate::identity::uses_pairing() {
        return Err("The local demo check needs a paired fleet profile.".into());
    }
    let client = Client::new().map_err(|_| "The local demo API is unavailable.")?;
    client
        .me()
        .map_err(|error| format!("The paired owner could not sign in: {error}"))?;
    let initiatives = client
        .member_initiatives()
        .map_err(|error| format!("Could not list seeded initiatives: {error}"))?;
    let projects = client
        .projects(&subspace_api_client::PageRequest::default())
        .map_err(|error| format!("Could not list seeded projects: {error}"))?;
    if !initiatives
        .iter()
        .any(|initiative| initiative.name == "Navigation console")
        || !projects.items.iter().any(|project| project.key == "NAV")
    {
        return Err(
            "The paired owner cannot see the seeded Navigation console initiative and NAV project."
                .into(),
        );
    }
    let (host, port) = &network
        .ok_or("The demo must use embedded Headscale.")?
        .primary_irc;
    let login = client
        .irc_credential(host, *port)
        .map_err(|error| format!("Could not issue IRC sign-in for the paired owner: {error}"))?;
    check_irc(host, *port, login)?;
    println!(
        "Paired owner authenticated over Headscale. Seeded NAV data and IRC sign-in verified."
    );
    Ok(())
}

fn check_irc(
    host: &str,
    port: u16,
    login: subspace_api_client::IrcCredential,
) -> Result<(), String> {
    use std::time::Instant;
    use subspace_client_irc::{Command, ConnectionStatus, Event, NetworkConfig, Runtime};

    let mut irc: NetworkConfig = serde_json::from_value(json!({
        "id": "local-demo", "host": host, "port": port, "nickname": login.account,
    }))
    .map_err(|_| "The local IRC configuration is invalid.")?;
    irc.sasl = Some(subspace_client_irc::Sasl {
        username: login.account.clone(),
        password: login.password.expose().to_owned(),
        external: false,
        password_file: None,
        credential: None,
    });
    let runtime = Runtime::start();
    runtime.send(Command::Configure(vec![irc]));
    let deadline = Instant::now() + IRC_CHECK_TIMEOUT;
    while Instant::now() < deadline {
        if runtime.drain().into_iter().any(|event| {
            matches!(event, Event::Status {
                status: ConnectionStatus::Connected { nick }, ..
            } if nick.eq_ignore_ascii_case(&login.account))
        }) {
            return Ok(());
        }
        std::thread::sleep(IRC_CHECK_POLL);
    }
    Err("The paired owner could not sign in to private IRC.".into())
}
