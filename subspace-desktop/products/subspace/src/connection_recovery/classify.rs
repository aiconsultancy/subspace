//! Which startup failures the window can fix, decided from the failure's
//! kind and a fresh read of the profile, never from message text.
use std::fs;
use std::io::Read as _;
use std::path::Path;

use serde_json::{Map, Value};
use url::Url;

use super::Environment;
use crate::connection::{self, PairingTransport};
use crate::launch::{Failure, PairingProblem};

const MAX_SETTINGS_BYTES: u64 = 64 * 1024;
pub(super) const PAIRING: &str = "pairing";
/// The settings the window owns: a wrong one is its to correct.
const OWNED: [&str; 2] = ["api_url", "pairing_transport"];

/// The connection file as found on disk.
#[derive(Debug, Clone)]
pub(super) enum Settings {
    Missing,
    /// Settings this build accepts.
    Parsed(Map<String, Value>),
    /// A JSON object whose only problems are in the settings the window
    /// owns; the rest are kept.
    Repairable(Map<String, Value>),
    /// A JSON object with a problem elsewhere, which is not the window's.
    Unrelated,
    /// Not a JSON object: replaced only with consent, keeping a backup.
    Malformed,
}

impl Settings {
    /// The entries a save keeps, or why it cannot save.
    pub(super) fn kept(self) -> Result<Map<String, Value>, String> {
        match self {
            Settings::Parsed(map) | Settings::Repairable(map) => Ok(map),
            Settings::Missing | Settings::Malformed => Ok(Map::new()),
            Settings::Unrelated => Err(
                "The connection settings have a problem setup cannot fix, so Subspace left them unchanged."
                    .into(),
            ),
        }
    }

    pub(super) fn map(&self) -> Option<&Map<String, Value>> {
        match self {
            Settings::Parsed(map) | Settings::Repairable(map) => Some(map),
            _ => None,
        }
    }
}

/// The window's reason for `failure`, when setup can fix it.
pub(super) fn problem(
    profile: &Path,
    connection: &Path,
    settings: &Settings,
    environment: &Environment,
    failure: &Failure,
) -> Option<&'static str> {
    match failure {
        Failure::MissingPairingNetwork(_) => Some(
            "This device has no Headscale network profile yet. Import a device invite, or use an existing private network.",
        ),
        Failure::Pairing(_, error) => pairing_problem(error.kind, environment),
        Failure::File(path, _) if path == connection => {
            file_problem(profile, settings, environment)
        }
        Failure::HeadscaleStartup(..) if pairs(environment, settings.map()) => Some(
            "Subspace could not start Headscale. Import a device invite, or use an existing private network.",
        ),
        Failure::HeadscaleStartup(..) => None,
        Failure::File(..) | Failure::Environment(_) | Failure::ConnectionSetup(..) => None,
    }
}

fn pairing_problem(kind: PairingProblem, environment: &Environment) -> Option<&'static str> {
    match kind {
        PairingProblem::Address if environment.api_url.is_some() => None,
        PairingProblem::Address => Some("The API address must be the deployment's HTTPS address."),
        PairingProblem::MissingInvite => Some("This device needs an invite to finish pairing."),
        PairingProblem::InvalidInvite => {
            Some("The saved invite cannot be used. Choose the invite you were sent.")
        }
        PairingProblem::InviteDestination => {
            Some("Choose an invite for the Subspace API this device uses.")
        }
        PairingProblem::InviteRefused => {
            Some("The deployment refused the invite or it has expired. Choose a fresh invite.")
        }
        PairingProblem::Unreachable => {
            Some("Subspace could not reach the deployment over the current private network.")
        }
        PairingProblem::UnreadableIdentity | PairingProblem::Other => None,
    }
}

/// Only errors with product-authored text are included. File parse errors
/// can contain values from fields setup does not own.
pub(super) fn diagnostic(failure: &Failure) -> Option<String> {
    match failure {
        Failure::HeadscaleStartup(_, message) => Some(message.clone()),
        Failure::Pairing(_, error) if error.kind != PairingProblem::MissingInvite => {
            Some(error.message.clone())
        }
        Failure::Pairing(..)
        | Failure::MissingPairingNetwork(_)
        | Failure::File(..)
        | Failure::Environment(_)
        | Failure::ConnectionSetup(..) => None,
    }
}

/// A connection file the window can fix: unreadable settings for a paired
/// install, or a paired install's address or route the file sets wrongly.
fn file_problem(
    profile: &Path,
    settings: &Settings,
    environment: &Environment,
) -> Option<&'static str> {
    match settings {
        Settings::Malformed if pairs(environment, None) || paired_profile(profile) => Some(
            "The connection settings cannot be read. Saving replaces them and keeps the original as a backup.",
        ),
        Settings::Repairable(map) if pairs(environment, Some(map)) => {
            Some("The connection settings have an API address or route Subspace cannot use.")
        }
        Settings::Parsed(map)
            if environment.api_url.is_none()
                && pairs(environment, Some(map))
                && map
                    .get("api_url")
                    .and_then(Value::as_str)
                    .is_some_and(|url| !https_api(url)) =>
        {
            Some("The API address must be the deployment's HTTPS address.")
        }
        _ => None,
    }
}

pub(super) fn effective_address<'a>(
    environment: &'a Environment,
    file: Option<&'a Map<String, Value>>,
) -> &'a str {
    environment
        .api_url
        .as_deref()
        .or_else(|| {
            file.and_then(|map| map.get("api_url"))
                .and_then(Value::as_str)
        })
        .unwrap_or(&environment.stamped_api_url)
}

/// Whether the effective identity provider is pairing.
fn pairs(environment: &Environment, file: Option<&Map<String, Value>>) -> bool {
    let from_file = file
        .and_then(|map| map.get("identity_provider"))
        .and_then(Value::as_str);
    environment
        .provider
        .as_deref()
        .or(from_file)
        .unwrap_or(&environment.stamped_provider)
        .trim()
        == PAIRING
}

/// Whether the profile holds pairing files, so unreadable settings belong
/// to a paired install.
fn paired_profile(profile: &Path) -> bool {
    [
        crate::pairing::IDENTITY_STORE,
        crate::enrolment::NETWORK_FILE,
        crate::enrolment::PAIRING_FILE,
    ]
    .iter()
    .any(|name| profile.join(name).symlink_metadata().is_ok())
}

pub(super) fn transport_of(map: &Map<String, Value>) -> PairingTransport {
    match map.get("pairing_transport").and_then(Value::as_str) {
        Some("system") => PairingTransport::System,
        _ => PairingTransport::Embedded,
    }
}

pub(super) fn https_api(address: &str) -> bool {
    Url::parse(address).is_ok_and(|url| url.scheme() == "https")
        && crate::settings::valid_api_url(address)
}

pub(super) fn same_origin(left: &str, right: &str) -> bool {
    match (Url::parse(left.trim()), Url::parse(right.trim())) {
        (Ok(left), Ok(right)) => left.origin() == right.origin(),
        _ => false,
    }
}

/// The connection file as [`Settings`]. An unreadable file, a link or a
/// folder is an error, so nothing replaces it.
pub(super) fn read_settings(path: &Path) -> Result<Settings, String> {
    let refused = || {
        format!(
            "The connection settings at {} cannot be read, so Subspace left them unchanged.",
            path.display()
        )
    };
    let info = match fs::symlink_metadata(path) {
        Ok(info) => info,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Settings::Missing),
        Err(_) => return Err(refused()),
    };
    if !info.is_file() {
        return Err(refused());
    }
    let mut data = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(MAX_SETTINGS_BYTES + 1).read_to_end(&mut data))
        .map_err(|_| refused())?;
    if data.len() as u64 > MAX_SETTINGS_BYTES {
        return Err(refused());
    }
    let object = serde_json::from_slice::<Map<String, Value>>(&data).ok();
    Ok(object.map_or(Settings::Malformed, |map| classify(path, map)))
}

/// A JSON object by where its problem lies, if anywhere.
fn classify(path: &Path, map: Map<String, Value>) -> Settings {
    let accepted = |map: &Map<String, Value>| {
        serde_json::to_string(map).is_ok_and(|text| connection::parse(path, &text).is_ok())
    };
    if accepted(&map) {
        return Settings::Parsed(map);
    }
    let mut rest = map.clone();
    rest.retain(|key, _| !OWNED.contains(&key.as_str()));
    match accepted(&rest) {
        true => Settings::Repairable(map),
        false => Settings::Unrelated,
    }
}
