//! Owner-only state for each configured coordinator.
use std::fs;
use std::path::{Path, PathBuf};
use url::Url;

const HTTPS_PORT: u16 = 443;
const MAX_ENROLMENT_KEY_BYTES: u64 = 2048;
#[cfg(unix)]
const PRIVATE_DIRECTORY_MODE: u32 = 0o700;
#[cfg(unix)]
const GROUP_OR_OTHER_MODE: u32 = 0o077;

pub(super) fn state_directory(profile: &Path, control: &Url) -> Result<PathBuf, String> {
    let host = control_host(control)?;
    let path = profile.join(format!(
        "embedded-{}-{}",
        host,
        control.port_or_known_default().unwrap_or(HTTPS_PORT)
    ));
    create_private_directory(&path)?;
    Ok(path)
}

fn control_host(control: &Url) -> Result<&str, String> {
    let host = match control.host() {
        Some(url::Host::Domain(host)) => host,
        Some(url::Host::Ipv4(ip)) if ip.is_loopback() => "local-ipv4",
        Some(url::Host::Ipv6(ip)) if ip.is_loopback() => "local-ipv6",
        _ => return Err("The Headscale address needs a DNS name or a loopback address.".into()),
    };
    if control.scheme() != "https"
        || !control.username().is_empty()
        || control.password().is_some()
        || control.path() != "/"
        || control.query().is_some()
        || control.fragment().is_some()
        || !valid_host(host)
    {
        return Err("The Headscale address must be an HTTPS origin.".into());
    }
    Ok(host)
}

fn create_private_directory(path: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(PRIVATE_DIRECTORY_MODE);
    }
    builder
        .create(path)
        .map_err(|_| "Could not create the network state directory.")?;
    let metadata =
        fs::symlink_metadata(path).map_err(|_| "Could not read the network state directory.")?;
    if !metadata.is_dir() || !is_private(&metadata) {
        return Err("The network state directory must be private.".into());
    }
    Ok(())
}

fn valid_host(host: &str) -> bool {
    host.bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
}

pub(super) fn enrolment_key(path: &Path) -> Result<Option<String>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Could not read the network enrolment key.".into()),
    };
    if !metadata.is_file() || !is_private(&metadata) || metadata.len() > MAX_ENROLMENT_KEY_BYTES {
        return Err("The network enrolment key must be a private file.".into());
    }
    let key = fs::read_to_string(path).map_err(|_| "Could not read the network enrolment key.")?;
    Ok(Some(key.trim().to_owned()))
}

fn is_private(metadata: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & GROUP_OR_OTHER_MODE == 0
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        true
    }
}
