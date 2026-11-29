//! A paired workstation signs each API request with its own device key.
pub(crate) mod demo;
mod device;
mod profile;

use serde_json::json;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use subspace_framework::core::{Secret, vault};
use url::Url;

use self::device::{Device, Signer};
use self::profile::{invite_path, lock_profile, read_invite};

pub(crate) fn lock_enrolment(profile: &Path) -> Result<fs::File, String> {
    lock_profile(profile)
}

/// Redeems once and keeps the device key in this installation's private vault.
/// The same pending key survives a lost response or interrupted first launch.
pub(crate) fn start(profile: &Path, invite_file: Option<&str>) -> Result<(), String> {
    let base = subspace_api_client::configured_api_origin()
        .and_then(|origin| Url::parse(origin).ok())
        .ok_or("Device pairing requires a configured private API.")?;
    let _lock = lock_profile(profile)?;
    let pairing = Enrollment {
        store: vault::file(profile.join("paired-device.json")),
        active: format!("{}:device", base.origin().ascii_serialization()),
        pending: format!("{}:pending", base.origin().ascii_serialization()),
        base,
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
        confirm_pairing(&self.base, &signer, &device, &invite, retrying)?;
        self.store
            .save(&self.active, &secret)
            .map_err(|_| "Could not save the paired device.")?;
        self.store
            .delete(&self.pending)
            .map_err(|_| "Could not clear the pending device.")?;
        fs::remove_file(invite).map_err(|_| "Could not clear the redeemed pairing invite.")?;
        Ok(signer)
    }
}

fn confirm_pairing(
    base: &Url,
    signer: &Signer,
    device: &Device,
    invite: &Path,
    retrying: bool,
) -> Result<(), String> {
    let http = subspace_api_client::pairing_agent()
        .map_err(|_| "Pairing needs an active private connection.")?;
    let endpoint = |path: &str| format!("{}{path}", base.as_str());
    let verify = || -> Result<(), ureq::Error> {
        let token = signer
            .token()
            .map_err(|_| ureq::Error::Other("Could not sign the device token.".into()))?;
        http.get(endpoint("/v1/me"))
            .header("Authorization", format!("Bearer {}", token.expose()))
            .call()
            .map(drop)
    };
    if retrying && verify().is_ok() {
        return Ok(());
    }
    let invite = read_invite(invite)?;
    let body = json!({
        "invite": invite.trim(), "certificate": device.certificate, "label": "Subspace Desktop",
    })
    .to_string();
    let redeemed = http
        .post(endpoint("/v1/pairing/redeem"))
        .header("Content-Type", "application/json")
        .send(body.as_bytes());
    verify().map_err(|_| {
        if matches!(redeemed, Err(ureq::Error::StatusCode(401))) {
            "The owner pairing invite has expired or was refused. Generate a fresh invite for this installation."
        } else {
            "Could not confirm owner pairing with the private API. Open Subspace again to retry."
        }.into()
    })
}
