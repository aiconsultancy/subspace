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
pub(crate) use self::profile::{bind_invite, check_identity_store, is_sign_in_invite};
use self::profile::{invite_path, lock_profile, read_invite};
use crate::connection::{Connection, PairingTransport};
use crate::embedded_network::{self, EmbeddedNetwork};
use crate::launch::{Failure, PairingError, PairingProblem};

/// The saved device identities, by API origin.
pub(crate) const IDENTITY_STORE: &str = "paired-device.json";

pub(crate) fn lock_enrolment(profile: &Path) -> Result<fs::File, String> {
    lock_profile(profile)
}

/// The vault account of the paired device for `origin`.
pub(crate) fn active_account(origin: &Url) -> String {
    format!("{}:device", origin.origin().ascii_serialization())
}

/// Whether this profile holds a readable paired identity for `origin`.
/// An unreadable store is an error, never "no identity".
pub(crate) fn has_identity(profile: &Path, origin: &Url) -> Result<bool, PairingError> {
    let path = profile.join(IDENTITY_STORE);
    check_identity_store(&path)?;
    let saved = vault::file(path)
        .load(&active_account(origin))
        .map_err(|_| unreadable_identity())?;
    let Some(secret) = saved else {
        return Ok(false);
    };
    let device: Device =
        serde_json::from_str(secret.expose()).map_err(|_| unreadable_identity())?;
    device
        .signer(origin.origin().ascii_serialization())
        .map_err(|_| unreadable_identity())?;
    Ok(true)
}

/// Saves a fresh paired identity for `origin`, as a completed pairing does.
#[cfg(test)]
pub(crate) fn save_fixture_identity(profile: &Path, origin: &Url) -> Result<(), String> {
    let device = serde_json::to_string(&Device::generate()?).map_err(|error| error.to_string())?;
    vault::file(profile.join(IDENTITY_STORE))
        .save(&active_account(origin), &Secret::new(device))
        .map_err(|_| "Could not save the test identity.".into())
}

pub(crate) fn configure(
    connection_file: Option<&Path>,
    file: Option<&Connection>,
) -> Result<Option<EmbeddedNetwork>, Failure> {
    let file_path = connection_file.ok_or_else(|| {
        Failure::Environment("Device pairing requires a profile directory.".into())
    })?;
    let profile = file_path.parent().ok_or_else(|| {
        Failure::Environment("Device pairing requires a profile directory.".into())
    })?;
    if file.is_none()
        && matches!(profile.symlink_metadata(), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
    {
        return Err(Failure::MissingPairingNetwork(profile.to_owned()));
    }
    let _lock = lock_profile(profile)
        .map_err(|message| Failure::ConnectionSetup(profile.to_owned(), message))?;
    crate::connection_recovery::settle_locked(profile)?;
    verify_connection(file_path, file)?;
    let transport = file.map(|file| file.transport).unwrap_or_default();
    if transport == PairingTransport::System {
        embedded_network::read_native_fleet_sites(profile)?;
        start(profile, Some("device-invite"), transport)
            .map_err(|error| Failure::Pairing(profile.to_owned(), error))?;
        return Ok(None);
    }
    let network = embedded_network::start(connection_file)?
        .ok_or_else(|| Failure::MissingPairingNetwork(profile.to_owned()))?;
    start(profile, network.owner_invite_file.as_deref(), transport)
        .map_err(|error| Failure::Pairing(profile.to_owned(), error))?;
    crate::enrolment::use_profile(profile);
    Ok(Some(network))
}

fn verify_connection(path: &Path, expected: Option<&Connection>) -> Result<(), Failure> {
    let current =
        crate::connection::read(path).map_err(|error| Failure::File(path.to_owned(), error))?;
    if current.as_ref() != expected {
        return Err(Failure::ConnectionSetup(
            path.parent().unwrap_or(path).to_owned(),
            "Connection settings changed in another window before pairing. Open Subspace again to use the saved settings.".into(),
        ));
    }
    Ok(())
}

/// Redeems once and keeps the device key in this installation's private vault.
/// The same pending key survives a lost response or interrupted first launch.
fn start(
    profile: &Path,
    invite_file: Option<&str>,
    transport: PairingTransport,
) -> Result<(), PairingError> {
    let base = subspace_api_client::configured_api_origin()
        .and_then(|origin| Url::parse(origin).ok())
        .filter(|url| url.scheme() == "https")
        .ok_or_else(|| {
            PairingError::new(
                PairingProblem::Address,
                "Device pairing requires an HTTPS Subspace API address.",
            )
        })?;
    let http = match transport {
        PairingTransport::Embedded => subspace_api_client::pairing_agent().map_err(|_| {
            PairingError::other("Pairing needs an active embedded Headscale connection.")
        })?,
        PairingTransport::System => subspace_api_client::system_pairing_agent(),
    };
    let store = profile.join(IDENTITY_STORE);
    check_identity_store(&store)?;
    let pairing = Enrollment {
        store: vault::file(store),
        active: active_account(&base),
        pending: format!("{}:pending", base.origin().ascii_serialization()),
        base,
        http,
    };
    let signer = Arc::new(pairing.enroll(profile, invite_file)?);
    subspace_api_client::use_native_account(|| 1, |_| Some(1), move || signer.token());
    Ok(())
}

fn unreadable_identity() -> PairingError {
    PairingError::new(
        PairingProblem::UnreadableIdentity,
        "The saved device cannot be read. Subspace has left it unchanged.",
    )
}

struct Enrollment {
    store: Box<dyn vault::Vault>,
    active: String,
    pending: String,
    base: Url,
    http: ureq::Agent,
}

enum Confirmation {
    Existing,
    SubmittedInvite,
}

impl Enrollment {
    fn saved(&self, name: &str) -> Result<Option<Device>, PairingError> {
        self.store
            .load(name)
            .map_err(|_| unreadable_identity())?
            .map(|secret| serde_json::from_str(secret.expose()).map_err(|_| unreadable_identity()))
            .transpose()
    }

    // qual:allow(iosp) reason: "The pairing transaction orders durable key writes, redemption and recovery."
    fn enroll(&self, profile: &Path, invite_file: Option<&str>) -> Result<Signer, PairingError> {
        let audience = self.base.origin().ascii_serialization();
        if let Some(active) = self.saved(&self.active)? {
            return active.signer(audience).map_err(|_| unreadable_identity());
        }
        let invite = invite_path(profile, invite_file)?;
        let prior = self.saved(&self.pending)?;
        let retrying = prior.is_some();
        // A fresh pairing keeps no key until it holds a usable invite.
        let code = match retrying {
            true => None,
            false => Some(read_invite(&invite, &self.base)?),
        };
        let device = match prior {
            Some(device) => device,
            None => Device::generate().map_err(PairingError::other)?,
        };
        let signer = device.signer(audience).map_err(|_| unreadable_identity())?;
        let secret = Secret::new(
            serde_json::to_string(&device)
                .map_err(|_| PairingError::other("Could not serialise the device."))?,
        );
        if !retrying {
            self.store.save(&self.pending, &secret).map_err(|_| {
                PairingError::other("Could not keep the device key before pairing.")
            })?;
        }
        let confirmation = self.confirm_pairing(&signer, &device, &invite, code)?;
        self.store
            .save(&self.active, &secret)
            .map_err(|_| PairingError::other("Could not save the paired device."))?;
        self.store
            .delete(&self.pending)
            .map_err(|_| PairingError::other("Could not clear the pending device."))?;
        if let Confirmation::SubmittedInvite = confirmation {
            fs::remove_file(invite)
                .map_err(|_| PairingError::other("Could not clear the redeemed pairing invite."))?;
        }
        Ok(signer)
    }

    /// Confirms a fresh pairing with `code`, or a retried one first without
    /// redeeming again, reading the invite only if that fails.
    fn confirm_pairing(
        &self,
        signer: &Signer,
        device: &Device,
        invite: &Path,
        code: Option<String>,
    ) -> Result<Confirmation, PairingError> {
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
        let code = match code {
            Some(code) => code,
            None if verify().is_ok() => return Ok(Confirmation::Existing),
            None => read_invite(invite, &self.base)?,
        };
        let body = json!({
            "invite": code, "certificate": device.certificate, "label": "Subspace Desktop",
        })
        .to_string();
        let redeemed = self
            .http
            .post(endpoint("/v1/pairing/redeem"))
            .header("Content-Type", "application/json")
            .send(body.as_bytes());
        verify()
            .map(|()| Confirmation::SubmittedInvite)
            .map_err(|_| pairing_failure(&redeemed))
    }
}

fn pairing_failure(
    redeemed: &Result<ureq::http::Response<ureq::Body>, ureq::Error>,
) -> PairingError {
    if matches!(redeemed, Err(ureq::Error::StatusCode(401))) {
        return PairingError::new(
            PairingProblem::InviteRefused,
            "The pairing invite expired or was refused. Create a fresh invite for this device and its network connection.",
        );
    }
    PairingError::new(
        PairingProblem::Unreachable,
        "Could not confirm pairing with the private Subspace API. Check that your private network is connected and can reach the API, then reopen Subspace.",
    )
}
