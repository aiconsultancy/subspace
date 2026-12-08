//! The checks that every pairing link value passes, whether it is parsed or
//! built by a caller.

use url::Url;

use super::PairingLinkError;

const INVITE_PREFIX: &str = "spair1.";
const INVITE_SECRET_LENGTH: usize = 64;
const FINGERPRINT_LENGTH: usize = 64;

enum OriginError {
    Insecure,
    Invalid,
}

/// An HTTPS origin in canonical form: `https://host[:port]`, optionally followed
/// by one `/`. Anything the URL parser would rewrite is rejected, so the raw
/// text must match its own serialisation: no credentials, query, fragment, dot
/// segments, backslashes, whitespace, IPv4 shorthand, port 0, default port,
/// uppercase host or non-ASCII (IDN) host. Punycode must be given explicitly.
fn https_origin(value: &str) -> Result<Url, OriginError> {
    let url = Url::parse(value).map_err(|_| OriginError::Invalid)?;
    if url.scheme() != "https" {
        return Err(OriginError::Insecure);
    }
    let canonical = url.origin().ascii_serialization();
    let bare = value.strip_suffix('/').unwrap_or(value);
    if bare != canonical || url.port() == Some(0) {
        return Err(OriginError::Invalid);
    }
    Ok(url)
}

pub(super) fn api_origin(value: &str) -> Result<Url, PairingLinkError> {
    https_origin(value).map_err(|error| match error {
        OriginError::Insecure => PairingLinkError::InsecureApi,
        OriginError::Invalid => PairingLinkError::InvalidApi,
    })
}

pub(super) fn control_origin(value: &str) -> Result<Url, PairingLinkError> {
    https_origin(value).map_err(|error| match error {
        OriginError::Insecure => PairingLinkError::InsecureControl,
        OriginError::Invalid => PairingLinkError::InvalidControl,
    })
}

pub(super) fn require_control_for_key(
    has_key: bool,
    has_control: bool,
) -> Result<(), PairingLinkError> {
    if has_key && !has_control {
        return Err(PairingLinkError::KeyWithoutControl);
    }
    Ok(())
}

pub(super) fn parse_invite(value: &str) -> Result<&str, PairingLinkError> {
    let secret = value
        .strip_prefix(INVITE_PREFIX)
        .ok_or(PairingLinkError::InvalidInvite)?;
    let is_valid = secret.len() == INVITE_SECRET_LENGTH
        && secret
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
    if !is_valid {
        return Err(PairingLinkError::InvalidInvite);
    }
    Ok(value)
}

pub(super) fn parse_key(value: &str) -> Result<&str, PairingLinkError> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(PairingLinkError::InvalidKey);
    }
    Ok(value)
}

pub(super) fn parse_fingerprint(value: &str) -> Result<String, PairingLinkError> {
    let is_valid =
        value.len() == FINGERPRINT_LENGTH && value.bytes().all(|byte| byte.is_ascii_hexdigit());
    if !is_valid {
        return Err(PairingLinkError::InvalidFingerprint);
    }
    Ok(value.to_ascii_lowercase())
}
