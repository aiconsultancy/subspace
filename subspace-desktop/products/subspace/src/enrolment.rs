//! A one-use operator export and first-run import for an embedded network and pairing invite.
use std::fs;
use std::io::{Read as _, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use subspace_api_client::pairing::Invite;
use subspace_framework::product::ProductDescriptor;
use url::Url;

static TEMPLATE: OnceLock<Value> = OnceLock::new();

const MAX_BYTES: usize = 256 * 1024;
const MIN_HEADSCALE_KEY_LENGTH: usize = 12;
const MAX_HEADSCALE_KEY_LENGTH: usize = 512;
const PAIRING_CODE_LENGTH: usize = 64;
#[cfg(unix)]
const OTHER_PERMISSION_BITS: u32 = 0o077;
const PAIRING_FILE: &str = "device-invite";
const NETWORK_FILE: &str = "embedded-network.json";
const NETWORK_KEY: &str = "embedded-network.key";
const CONNECTION: &str = "connection.json";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    version: u32,
    api_url: String,
    network: Value,
    headscale_key: String,
    device_invite: String,
}

pub(crate) fn use_profile(profile: &Path) {
    if let Ok(contents) = fs::read(profile.join(NETWORK_FILE))
        && let Ok(network) = serde_json::from_slice::<Value>(&contents)
        && network.is_object()
    {
        let _ = TEMPLATE.set(network);
    }
}

pub(crate) fn coordinator() -> Option<String> {
    TEMPLATE.get()?["control_url"].as_str().and_then(origin)
}

fn origin(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

/// Builds the complete portable invite after the API has issued both credentials.
pub(crate) fn export(invite: &Invite, output: &mut impl Write) -> Result<(), String> {
    let mut network = TEMPLATE
        .get()
        .cloned()
        .ok_or("The network profile is unavailable.")?;
    let grant = invite
        .network()
        .ok_or("The coordinator returned no enrolment key.")?;
    let installed = network["control_url"].as_str().and_then(origin);
    if installed.is_none() || installed != origin(grant.coordinator()) {
        return Err("The coordinator that issued the key differs from the current profile.".into());
    }
    network["owner_invite_file"] = json!(PAIRING_FILE);
    let bundle = Bundle {
        version: 1,
        api_url: subspace_api_client::configured_api_origin()
            .ok_or("The fleet API is unavailable.")?
            .into(),
        network,
        headscale_key: grant.key().expose().into(),
        device_invite: invite.code().expose().into(),
    };
    serde_json::to_writer(output, &bundle).map_err(|_| "Could not save the issued invite.".into())
}

pub(crate) fn run_import(path: &Path, descriptor: &ProductDescriptor, version: &str) -> ExitCode {
    match import(path, descriptor, version) {
        Ok(()) => {
            println!("Enrolment installed. Open Subspace to pair this device.");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

/// Imports into a fresh profile. Refuse to replace an existing pairing or connection.
fn import(path: &Path, descriptor: &ProductDescriptor, version: &str) -> Result<(), String> {
    let connection = crate::connection::locate(descriptor, version)
        .ok_or("The product profile could not be located.")?;
    let profile = connection
        .parent()
        .ok_or("The product profile could not be located.")?;
    let bundle = read_bundle(path)?;
    install(bundle, profile)
}

fn read_bundle(path: &Path) -> Result<Bundle, String> {
    let invalid = || "This file is not a valid Subspace enrolment invite.".to_owned();
    let file = fs::File::open(path).map_err(|_| "The enrolment invite could not be opened.")?;
    let mut data = Vec::new();
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| invalid())?;
    if data.len() > MAX_BYTES {
        return Err(invalid());
    }
    let mut bundle: Bundle = serde_json::from_slice(&data).map_err(|_| invalid())?;
    if bundle.version != 1
        || subspace_api_client::api_base(&bundle.api_url).is_err()
        || origin(&bundle.api_url).is_none()
        || bundle
            .network
            .get("control_url")
            .and_then(Value::as_str)
            .and_then(origin)
            .is_none()
        || !credential(
            &bundle.headscale_key,
            MIN_HEADSCALE_KEY_LENGTH,
            MAX_HEADSCALE_KEY_LENGTH,
        )
        || !bundle
            .device_invite
            .strip_prefix("spair1.")
            .is_some_and(|secret| credential(secret, PAIRING_CODE_LENGTH, PAIRING_CODE_LENGTH))
    {
        return Err(invalid());
    }
    bundle.network["owner_invite_file"] = json!(PAIRING_FILE);
    Ok(bundle)
}

fn credential(value: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn install(bundle: Bundle, profile: &Path) -> Result<(), String> {
    fs::create_dir_all(profile).map_err(|_| "Could not create the profile directory.")?;
    let lock = crate::pairing::lock_enrolment(profile)?;
    if !matches!(profile.join("paired-device.json").symlink_metadata(), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
    {
        return Err("This profile already has a device identity. Use a fresh profile.".into());
    }
    let files = [
        (NETWORK_FILE, bundle.network.to_string()),
        (NETWORK_KEY, bundle.headscale_key),
        (PAIRING_FILE, bundle.device_invite),
        (
            CONNECTION,
            json!({ "api_url": bundle.api_url, "identity_provider": "pairing" }).to_string(),
        ),
    ];
    publish(profile, files)?;
    drop(lock);
    Ok(())
}

fn publish<const N: usize>(profile: &Path, files: [(&str, String); N]) -> Result<(), String> {
    let failed = || "Could not install the enrolment invite in the profile.".to_owned();
    let mut staged = Vec::new();
    for (name, text) in files {
        let path = profile.join(name);
        match path.symlink_metadata() {
            Ok(info) if info.is_file() && contents_match(&path, &info, &text) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            _ => return Err("This profile already contains different connection or enrolment files. Use a fresh profile.".into()),
        }
        let mut file = tempfile::NamedTempFile::new_in(profile).map_err(|_| failed())?;
        writeln!(file, "{text}")
            .and_then(|()| file.as_file().sync_all())
            .map_err(|_| failed())?;
        staged.push((path, file));
    }
    let mut installed: Vec<PathBuf> = Vec::new();
    for (path, file) in staged {
        if file.persist_noclobber(&path).is_err() {
            for path in installed {
                let _ = fs::remove_file(path);
            }
            return Err(failed());
        }
        installed.push(path);
    }
    Ok(())
}

fn contents_match(path: &Path, info: &fs::Metadata, text: &str) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        if info.permissions().mode() & OTHER_PERMISSION_BITS != 0 {
            return false;
        }
    }
    #[cfg(not(unix))]
    let _ = info;
    let mut saved = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take((text.len() + 2) as u64).read_to_end(&mut saved))
        .is_ok()
        && saved.strip_suffix(b"\n") == Some(text.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_partial_enrolment_can_resume_without_replacing_other_profiles() {
        let profile = tempfile::tempdir().unwrap();
        let path = profile.path();
        publish(path, [(NETWORK_KEY, "first".into())]).unwrap();
        assert!(publish(path, [(NETWORK_KEY, "different".into())]).is_err());
        publish(
            path,
            [(NETWORK_KEY, "first".into()), (CONNECTION, "{}".into())],
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(path.join(NETWORK_KEY)).unwrap(),
            "first\n"
        );
        assert_eq!(fs::read_to_string(path.join(CONNECTION)).unwrap(), "{}\n");
    }
}
