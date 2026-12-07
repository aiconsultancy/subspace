//! A paired workstation signs each API request with its own device key.
pub(crate) mod demo;
mod device;
mod profile;
#[cfg(test)]
mod tests;

use serde_json::json;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use subspace_framework::core::{Secret, vault};
use url::Url;

use self::device::{Device, Signer};
use self::profile::{invite_path, lock_profile, read_invite};
use crate::connection::{Connection, PairingTransport};
use crate::embedded_network::{self, EmbeddedNetwork};
use crate::launch::Failure;

pub(crate) fn lock_enrolment(profile: &Path) -> Result<fs::File, String> {
    lock_profile(profile)
}

pub(crate) fn configure(
    connection_file: Option<&Path>,
    file: Option<&Connection>,
) -> Result<Option<EmbeddedNetwork>, Failure> {
    let profile = connection_file.and_then(Path::parent).ok_or_else(|| {
        Failure::Environment("Device pairing requires a profile directory.".into())
    })?;
    let transport = file.map(|file| file.transport).unwrap_or_default();
    if transport == PairingTransport::System {
        embedded_network::read_native_fleet_sites(profile)?;
        start(profile, Some("device-invite"), transport)
            .map_err(|message| Failure::Pairing(profile.to_owned(), message))?;
        return Ok(None);
    }
    let network = embedded_network::start(connection_file)?
        .ok_or_else(|| Failure::MissingPairingNetwork(profile.to_owned()))?;
    start(profile, network.owner_invite_file.as_deref(), transport)
        .map_err(|message| Failure::Pairing(profile.to_owned(), message))?;
    crate::enrolment::use_profile(profile);
    Ok(Some(network))
}

/// Redeems once and keeps the device key in this installation's private vault.
/// The same pending key survives a lost response or interrupted first launch.
fn start(
    profile: &Path,
    invite_file: Option<&str>,
    transport: PairingTransport,
) -> Result<(), String> {
    let base = subspace_api_client::configured_api_origin()
        .and_then(|origin| Url::parse(origin).ok())
        .filter(|url| url.scheme() == "https")
        .ok_or("Device pairing requires an HTTPS Subspace API address.")?;
    let http = match transport {
        PairingTransport::Embedded => subspace_api_client::pairing_agent()
            .map_err(|_| "Pairing needs an active embedded Headscale connection.")?,
        PairingTransport::System => subspace_api_client::system_pairing_agent(),
    };
    let _lock = lock_profile(profile)?;
    let pairing = Enrollment {
        store: vault::file(profile.join("paired-device.json")),
        active: format!("{}:device", base.origin().ascii_serialization()),
        pending: format!("{}:pending", base.origin().ascii_serialization()),
        base,
        http,
    };
    let signer = Arc::new(pairing.enroll(profile, invite_file)?);
    subspace_api_client::use_native_account(|| 1, |_| Some(1), move || signer.token());
    Ok(())
}

struct Enrollment {
    store: Box<dyn vault::Vault>,
    active: String,
    pending: String,
    base: Url,
    http: ureq::Agent,
}

impl Enrollment {
    fn saved(&self, name: &str) -> Result<Option<Device>, String> {
        self.store
            .load(name)
            .map_err(|_| "Could not read the device key.")?
            .map(|secret| {
                serde_json::from_str(secret.expose())
                    .map_err(|_| "The saved device cannot be read.".into())
            })
            .transpose()
    }

    // qual:allow(iosp) reason: "The pairing transaction orders durable key writes, redemption and recovery."
    fn enroll(&self, profile: &Path, invite_file: Option<&str>) -> Result<Signer, String> {
        let audience = self.base.origin().ascii_serialization();
        if let Some(active) = self.saved(&self.active)? {
            return active.signer(audience);
        }
        let invite = invite_path(profile, invite_file)?;
        let prior = self.saved(&self.pending)?;
        let retrying = prior.is_some();
        let device = match prior {
            Some(device) => device,
            None => Device::generate()?,
        };
        let signer = device.signer(audience)?;
        let secret = Secret::new(
            serde_json::to_string(&device).map_err(|_| "Could not serialise the device.")?,
        );
        if !retrying {
            self.store
                .save(&self.pending, &secret)
                .map_err(|_| "Could not keep the device key before pairing.")?;
        }
        self.confirm_pairing(&signer, &device, &invite, retrying)?;
        self.store
            .save(&self.active, &secret)
            .map_err(|_| "Could not save the paired device.")?;
        self.store
            .delete(&self.pending)
            .map_err(|_| "Could not clear the pending device.")?;
        fs::remove_file(invite).map_err(|_| "Could not clear the redeemed pairing invite.")?;
        Ok(signer)
    }
    fn confirm_pairing(
        &self,
        signer: &Signer,
        device: &Device,
        invite: &Path,
        retrying: bool,
    ) -> Result<(), String> {
        let endpoint = |path: &str| format!("{}{path}", self.base.as_str());
        let verify = || -> Result<(), ureq::Error> {
            let token = signer
                .token()
                .map_err(|_| ureq::Error::Other("Could not sign the device token.".into()))?;
            self.http
                .get(endpoint("/v1/me"))
                .header("Authorization", format!("Bearer {}", token.expose()))
                .call()
                .and_then(|response| {
                    if response.status() == ureq::http::StatusCode::OK {
                        Ok(())
                    } else {
                        Err(ureq::Error::StatusCode(response.status().as_u16()))
                    }
                })
        };
        if retrying && verify().is_ok() {
            return Ok(());
        }
        let invite = read_invite(invite)?;
        let body = json!({
            "invite": invite.trim(), "certificate": device.certificate, "label": "Subspace Desktop",
        })
        .to_string();
        let redeemed = self
            .http
            .post(endpoint("/v1/pairing/redeem"))
            .header("Content-Type", "application/json")
            .send(body.as_bytes());
        verify().map_err(|_| pairing_failure(&redeemed).into())
    }
}

fn pairing_failure(
    redeemed: &Result<ureq::http::Response<ureq::Body>, ureq::Error>,
) -> &'static str {
    if matches!(redeemed, Err(ureq::Error::StatusCode(401))) {
        return "The pairing invite expired or was refused. Create a fresh invite for this device and its network connection.";
    }
    "Could not confirm pairing with the private Subspace API. Check that your private network is connected and can reach the API, then reopen Subspace."
}
