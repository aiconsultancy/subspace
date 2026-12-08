//! The `subspace://pair#…` link that carries a pairing invite into the app.
//!
//! The fields sit in the fragment, in `application/x-www-form-urlencoded` form.
//! A fragment is never sent to a server, so the invite stays out of request
//! lines and proxy logs. The parser is strict: unknown and repeated fields are
//! rejected, so a link means one thing or none.

use subspace_framework::core::Secret;
use url::{Url, form_urlencoded};

const PREFIX: &str = "subspace://pair#";
const VERSION: &str = "1";
const INVITE_PREFIX: &str = "spair1.";
const INVITE_SECRET_LENGTH: usize = 64;
const FINGERPRINT_LENGTH: usize = 64;

/// A parsed pairing link. `Debug` prints the invite and key as `***`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PairingLink {
    /// The API origin, `https://host[:port]`.
    pub api: Url,
    pub invite: Secret,
    /// Unix seconds at which the invite expires.
    pub expires_at: u64,
    /// The Headscale coordinator URL. Required when `key` is present.
    pub control: Option<Url>,
    /// A Headscale pre-auth key.
    pub key: Option<Secret>,
    /// The SHA-256 fingerprint of a private CA, as lowercase hex.
    pub ca_fingerprint: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PairingLinkError {
    #[error("This is not a Subspace pairing link.")]
    NotPairingLink,
    #[error("The pairing link has an unknown version.")]
    UnknownVersion,
    #[error("The pairing link has no `{0}` field.")]
    MissingField(&'static str),
    #[error("The pairing link repeats the `{0}` field.")]
    DuplicateField(&'static str),
    #[error("The pairing link has a field it does not know.")]
    UnknownField,
    #[error("The pairing link's API address must be an HTTPS origin with no path.")]
    InvalidApi,
    #[error("The pairing link's API address must use HTTPS.")]
    InsecureApi,
    #[error("The pairing link's invite is not a sign-in invite.")]
    InvalidInvite,
    #[error("The pairing link's expiry is not a Unix time in seconds.")]
    InvalidExpiry,
    #[error("The pairing link's invite has expired. Ask for a new link.")]
    Expired,
    #[error("The pairing link's coordinator address is not a valid URL.")]
    InvalidControl,
    #[error("The pairing link's coordinator address must use HTTPS.")]
    InsecureControl,
    #[error("The pairing link has a Headscale key but no coordinator address.")]
    KeyWithoutControl,
    #[error("The pairing link's Headscale key is empty.")]
    InvalidKey,
    #[error("The pairing link's CA fingerprint is not 64 hexadecimal digits.")]
    InvalidFingerprint,
}

impl PairingLink {
    /// Encodes the link with the fields in the order REQ-02 lists them.
    pub fn encode(&self) -> String {
        let mut fields = form_urlencoded::Serializer::new(String::new());
        fields
            .append_pair("v", VERSION)
            .append_pair("api", &self.api.origin().ascii_serialization())
            .append_pair("invite", self.invite.expose())
            .append_pair("exp", &self.expires_at.to_string());
        if let Some(control) = &self.control {
            fields.append_pair("control", control.as_str());
        }
        if let Some(key) = &self.key {
            fields.append_pair("key", key.expose());
        }
        if let Some(ca) = &self.ca_fingerprint {
            fields.append_pair("ca", ca);
        }
        format!("{PREFIX}{}", fields.finish())
    }

    /// Parses a link. `now` is the current Unix time in seconds; an invite
    /// that expires at or before it is rejected.
    pub fn parse(link: &str, now: u64) -> Result<Self, PairingLinkError> {
        Fields::read(link)?.validate(now)
    }
}

#[derive(Default)]
struct Fields {
    version: Option<String>,
    api: Option<String>,
    invite: Option<String>,
    expires_at: Option<String>,
    control: Option<String>,
    key: Option<String>,
    ca: Option<String>,
}

impl Fields {
    fn read(link: &str) -> Result<Self, PairingLinkError> {
        let fragment = link
            .strip_prefix(PREFIX)
            .ok_or(PairingLinkError::NotPairingLink)?;
        form_urlencoded::parse(fragment.as_bytes())
            .try_fold(Self::default(), |fields, (name, value)| {
                fields.insert(&name, value.into_owned())
            })
    }

    fn insert(mut self, name: &str, value: String) -> Result<Self, PairingLinkError> {
        let (field, slot) = self.slot(name).ok_or(PairingLinkError::UnknownField)?;
        store(field, slot, value)?;
        Ok(self)
    }

    fn validate(self, now: u64) -> Result<PairingLink, PairingLinkError> {
        check_version(required(&self.version, "v")?)?;
        let api = parse_api(required(&self.api, "api")?)?;
        let invite = Secret::new(parse_invite(required(&self.invite, "invite")?)?);
        let expires_at = unexpired(parse_expiry(required(&self.expires_at, "exp")?)?, now)?;
        let control = self.control.as_deref().map(parse_control).transpose()?;
        let key = self.key.map(parse_key).transpose()?.map(Secret::new);
        require_control_for_key(key.is_some(), control.is_some())?;
        let ca_fingerprint = self.ca.as_deref().map(parse_fingerprint).transpose()?;

        Ok(PairingLink {
            api,
            invite,
            expires_at,
            control,
            key,
            ca_fingerprint,
        })
    }

    fn slot(&mut self, name: &str) -> Option<(&'static str, &mut Option<String>)> {
        match name {
            "v" => Some(("v", &mut self.version)),
            "api" => Some(("api", &mut self.api)),
            "invite" => Some(("invite", &mut self.invite)),
            "exp" => Some(("exp", &mut self.expires_at)),
            "control" => Some(("control", &mut self.control)),
            "key" => Some(("key", &mut self.key)),
            "ca" => Some(("ca", &mut self.ca)),
            _ => None,
        }
    }
}

fn store(
    field: &'static str,
    slot: &mut Option<String>,
    value: String,
) -> Result<(), PairingLinkError> {
    if slot.replace(value).is_some() {
        return Err(PairingLinkError::DuplicateField(field));
    }
    Ok(())
}

fn required<'a>(
    value: &'a Option<String>,
    field: &'static str,
) -> Result<&'a str, PairingLinkError> {
    value
        .as_deref()
        .ok_or(PairingLinkError::MissingField(field))
}

fn check_version(version: &str) -> Result<(), PairingLinkError> {
    if version != VERSION {
        return Err(PairingLinkError::UnknownVersion);
    }
    Ok(())
}

fn unexpired(expires_at: u64, now: u64) -> Result<u64, PairingLinkError> {
    if expires_at <= now {
        return Err(PairingLinkError::Expired);
    }
    Ok(expires_at)
}

fn require_control_for_key(has_key: bool, has_control: bool) -> Result<(), PairingLinkError> {
    if has_key && !has_control {
        return Err(PairingLinkError::KeyWithoutControl);
    }
    Ok(())
}

fn parse_key(value: String) -> Result<String, PairingLinkError> {
    if value.is_empty() {
        return Err(PairingLinkError::InvalidKey);
    }
    Ok(value)
}

fn parse_api(value: &str) -> Result<Url, PairingLinkError> {
    let url = Url::parse(value).map_err(|_| PairingLinkError::InvalidApi)?;
    if url.scheme() != "https" {
        return Err(PairingLinkError::InsecureApi);
    }
    let is_origin = url.host().is_some()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none();
    if !is_origin {
        return Err(PairingLinkError::InvalidApi);
    }
    Ok(url)
}

fn parse_invite(value: &str) -> Result<&str, PairingLinkError> {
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

fn parse_expiry(value: &str) -> Result<u64, PairingLinkError> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(PairingLinkError::InvalidExpiry);
    }
    value.parse().map_err(|_| PairingLinkError::InvalidExpiry)
}

fn parse_control(value: &str) -> Result<Url, PairingLinkError> {
    let url = Url::parse(value).map_err(|_| PairingLinkError::InvalidControl)?;
    if url.scheme() != "https" {
        return Err(PairingLinkError::InsecureControl);
    }
    if url.host().is_none() {
        return Err(PairingLinkError::InvalidControl);
    }
    Ok(url)
}

fn parse_fingerprint(value: &str) -> Result<String, PairingLinkError> {
    let is_valid =
        value.len() == FINGERPRINT_LENGTH && value.bytes().all(|byte| byte.is_ascii_hexdigit());
    if !is_valid {
        return Err(PairingLinkError::InvalidFingerprint);
    }
    Ok(value.to_ascii_lowercase())
}

#[cfg(test)]
mod tests;
