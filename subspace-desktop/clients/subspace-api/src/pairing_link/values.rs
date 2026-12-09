//! The checks that every pairing link value passes. `parse_*_text` check the
//! wire text strictly and are used by the parser; the other functions check a
//! value that a caller has already parsed into a URL or string.

use url::{Host, Url};

use super::PairingLinkError;

const INVITE_PREFIX: &str = "spair1.";
const INVITE_SECRET_LENGTH: usize = 64;
const FINGERPRINT_LENGTH: usize = 64;
const MAX_HOST_BYTES: usize = 253;
const MAX_LABEL_BYTES: usize = 63;

/// Reads the `api` text. It must be an HTTPS origin written exactly as its
/// canonical serialisation, with at most one trailing `/`.
pub(super) fn parse_api_text(value: &str) -> Result<Url, PairingLinkError> {
    origin_text(
        value,
        PairingLinkError::InsecureApi,
        PairingLinkError::InvalidApi,
    )
    .and_then(|url| api_origin(&url))
}

/// Reads the `control` text. It must be an HTTPS origin in canonical form,
/// with no path other than the one allowed `/`.
pub(super) fn parse_control_text(value: &str) -> Result<Url, PairingLinkError> {
    origin_text(
        value,
        PairingLinkError::InsecureControl,
        PairingLinkError::InvalidControl,
    )
    .and_then(|url| control_origin(&url))
}

fn origin_text(
    value: &str,
    insecure: PairingLinkError,
    invalid: PairingLinkError,
) -> Result<Url, PairingLinkError> {
    let url = parse_https_url(value, insecure, invalid)?;
    check_host(&url, invalid)?;
    check_canonical_origin(value, &url, invalid)?;
    Ok(url)
}

fn parse_https_url(
    value: &str,
    insecure: PairingLinkError,
    invalid: PairingLinkError,
) -> Result<Url, PairingLinkError> {
    let url = Url::parse(value).map_err(|_| invalid)?;
    if url.scheme() != "https" {
        return Err(insecure);
    }
    Ok(url)
}

fn check_canonical_origin(
    value: &str,
    url: &Url,
    invalid: PairingLinkError,
) -> Result<(), PairingLinkError> {
    let canonical = url.origin().ascii_serialization();
    if value.strip_suffix('/').unwrap_or(value) != canonical {
        return Err(invalid);
    }
    Ok(())
}

/// The origin of an API URL. Its path must be empty, `/` or `/api` (`/api` is
/// dropped); userinfo, query, fragment and port 0 are rejected.
pub(super) fn api_origin(url: &Url) -> Result<Url, PairingLinkError> {
    origin(
        url,
        true,
        PairingLinkError::InsecureApi,
        PairingLinkError::InvalidApi,
    )
}

/// The origin of a coordinator URL. Its path must be empty or `/`; userinfo,
/// query, fragment and port 0 are rejected.
pub(super) fn control_origin(url: &Url) -> Result<Url, PairingLinkError> {
    origin(
        url,
        false,
        PairingLinkError::InsecureControl,
        PairingLinkError::InvalidControl,
    )
}

fn origin(
    url: &Url,
    allow_api_path: bool,
    insecure: PairingLinkError,
    invalid: PairingLinkError,
) -> Result<Url, PairingLinkError> {
    check_origin_parts(url, allow_api_path, insecure, invalid)?;
    check_host(url, invalid)?;
    Url::parse(&url.origin().ascii_serialization()).map_err(|_| invalid)
}

fn check_origin_parts(
    url: &Url,
    allow_api_path: bool,
    insecure: PairingLinkError,
    invalid: PairingLinkError,
) -> Result<(), PairingLinkError> {
    if url.scheme() != "https" {
        return Err(insecure);
    }
    let credential_free = url.username().is_empty() && url.password().is_none();
    let no_suffix = url.query().is_none() && url.fragment().is_none();
    let valid_path = matches!(url.path(), "" | "/") || (allow_api_path && url.path() == "/api");
    if !(credential_free && no_suffix && valid_path) || url.port() == Some(0) {
        return Err(invalid);
    }
    Ok(())
}

fn check_host(url: &Url, invalid: PairingLinkError) -> Result<(), PairingLinkError> {
    match url.host() {
        Some(Host::Domain(domain)) if is_valid_domain(domain) => Ok(()),
        Some(Host::Ipv4(_) | Host::Ipv6(_)) => Ok(()),
        _ => Err(invalid),
    }
}

fn is_valid_domain(domain: &str) -> bool {
    if domain.is_empty() || domain.len() > MAX_HOST_BYTES {
        return false;
    }
    let trimmed = domain.strip_suffix('.').unwrap_or(domain);
    if trimmed.is_empty() {
        return false;
    }
    let mut last_label = "";
    for label in trimmed.split('.') {
        if !is_valid_label(label) {
            return false;
        }
        last_label = label;
    }
    // The url crate already parses a final label that reads as an IPv4 number
    // (all digits, or `0x` and hex digits) as an IP address, so this is not
    // reached from a parsed URL. It keeps the grammar's rule explicit.
    !is_ipv4_number(last_label)
}

fn is_ipv4_number(label: &str) -> bool {
    let all_digits = label.bytes().all(|byte| byte.is_ascii_digit());
    let hexadecimal = label
        .strip_prefix("0x")
        .is_some_and(|hex| hex.bytes().all(|byte| byte.is_ascii_hexdigit()));
    all_digits || hexadecimal
}

fn is_valid_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= MAX_LABEL_BYTES
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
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

#[cfg(test)]
mod tests {
    use super::is_valid_domain;

    #[test]
    fn a_final_hex_label_after_0x_is_an_ipv4_number_not_a_domain() {
        assert!(!is_valid_domain("example.0x1f"));
        assert!(!is_valid_domain("example.0x"));
        assert!(!is_valid_domain("example.123"));
        assert!(is_valid_domain("example.0xz1"));
        assert!(is_valid_domain("example.x1f"));
    }
}
