//! Decode the portable invite without showing either of its credentials.
use std::fs;
use std::io::Read as _;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

use super::{NETWORK_FILE, NETWORK_KEY, PAIRING_FILE, origin};

const MAX_BYTES: usize = 256 * 1024;
const MIN_KEY_LENGTH: usize = 12;
const MAX_KEY_LENGTH: usize = 512;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Bundle {
    pub(super) version: u32,
    pub(super) api_url: String,
    pub(super) network: Value,
    pub(super) headscale_key: String,
    pub(super) device_invite: String,
}

pub(super) fn read_bundle(path: &Path) -> Result<Bundle, String> {
    let data = read_limited(path)?;
    parse_bundle(&data).ok_or_else(invalid)
}

fn invalid() -> String {
    "This file is not a valid Subspace enrolment invite.".to_owned()
}

fn read_limited(path: &Path) -> Result<Vec<u8>, String> {
    let info = fs::metadata(path).map_err(|_| "The enrolment invite could not be opened.")?;
    if !info.is_file() || info.len() > MAX_BYTES as u64 {
        return Err(invalid());
    }
    let file = fs::File::open(path).map_err(|_| "The enrolment invite could not be opened.")?;
    let mut data = Vec::new();
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| invalid())?;
    if data.len() > MAX_BYTES {
        return Err(invalid());
    }
    Ok(data)
}

fn parse_bundle(data: &[u8]) -> Option<Bundle> {
    let mut bundle: Bundle = serde_json::from_slice(data).ok()?;
    let valid = bundle.version == 1
        && subspace_api_client::api_base(&bundle.api_url).is_ok()
        && origin(&bundle.api_url).is_some()
        && bundle
            .network
            .get("control_url")
            .and_then(Value::as_str)
            .and_then(origin)
            .is_some()
        && valid_key(&bundle.headscale_key)
        && crate::pairing::is_sign_in_invite(&bundle.device_invite);
    if !valid {
        return None;
    }
    // Only an object has a control URL.
    bundle.network["owner_invite_file"] = json!(PAIRING_FILE);
    Some(bundle)
}

fn valid_key(value: &str) -> bool {
    (MIN_KEY_LENGTH..=MAX_KEY_LENGTH).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// A checked device invite. Debug output excludes both credentials.
#[derive(Clone)]
pub(crate) struct DeviceInvite(Bundle);

impl std::fmt::Debug for DeviceInvite {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("DeviceInvite")
            .field("api_url", &self.0.api_url)
            .finish_non_exhaustive()
    }
}

impl DeviceInvite {
    pub(crate) fn address(&self) -> &str {
        &self.0.api_url
    }

    pub(crate) fn files(
        &self,
        api: &Url,
        needs_invite: bool,
    ) -> Result<Vec<(&'static str, String)>, String> {
        let mut files = Vec::new();
        if needs_invite {
            let code = crate::pairing::bind_invite(self.0.device_invite.clone(), api)?;
            files.push((PAIRING_FILE, code));
        }
        files.extend([
            (NETWORK_KEY, self.0.headscale_key.clone()),
            (NETWORK_FILE, self.0.network.to_string()),
        ]);
        Ok(files)
    }
}

/// Reads a device invite the person chose, telling a sign-in invite apart.
pub(crate) fn read_device_invite(path: &Path) -> Result<DeviceInvite, String> {
    let data = read_limited(path)?;
    if let Some(bundle) = parse_bundle(&data) {
        let network = bundle.network.to_string();
        let valid = Url::parse(&bundle.api_url)
            .is_ok_and(|api| crate::embedded_network::valid_settings(network.as_bytes(), &api));
        return match valid {
            true => Ok(DeviceInvite(bundle)),
            false => Err(invalid()),
        };
    }
    let sign_in =
        std::str::from_utf8(&data).is_ok_and(|text| crate::pairing::is_sign_in_invite(text.trim()));
    Err(match sign_in {
        true => {
            "This is a sign-in invite. Choose Use an existing private network to use it.".into()
        }
        false => invalid(),
    })
}
