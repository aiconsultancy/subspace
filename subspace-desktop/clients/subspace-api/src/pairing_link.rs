//! The `subspace://pair#…` link that carries a pairing invite into the app.
//!
//! The fields sit in the fragment, in `application/x-www-form-urlencoded` form.
//! A fragment is never sent to a server, so the invite stays out of request
//! lines and proxy logs.
//!
//! Parsing checks syntax only. Callers trim surrounding whitespace before
//! parsing. The API judges whether an invite is still valid; the device uses
//! [`PairingLink::is_expired`] to decide whether to stop before it asks. The
//! parser is strict: unknown, repeated and empty fields are rejected, and every
//! field is percent-decoded strictly, so a malformed escape or invalid UTF-8 is
//! an error rather than replaced text.
//!
//! The order in which errors are reported is set out in `subspace-api/README.md`,
//! under Redeeming an invite.

use std::fmt;
use subspace_framework::core::Secret;
use url::{Url, form_urlencoded};

mod fields;
mod values;

const PREFIX: &str = "subspace://pair#";
const VERSION: &str = "1";

/// The longest link, in bytes, that is parsed or built. Both the incoming
/// text and the encoder's output must fit.
pub const MAX_LINK_BYTES: usize = 2048;
/// How far past `exp` a device still accepts a link, to allow for clock drift.
pub const EXPIRY_SKEW_SECONDS: u64 = 300;
/// How far ahead of the device clock `exp` may lie before a link is implausible.
pub const MAX_EXPIRY_AHEAD_SECONDS: u64 = 86_400;

/// A valid pairing link. Every field is checked by [`PairingLink::new`], so a
/// value of this type cannot hold an unchecked address, invite or key.
#[derive(Clone, PartialEq, Eq)]
pub struct PairingLink {
    api: Url,
    invite: Secret,
    expires_at: u64,
    control: Option<Url>,
    key: Option<Secret>,
    ca_fingerprint: Option<String>,
}

/// The values of a pairing link, before they are checked. `api` and `control`
/// are the origins of the URLs given: see [`PairingLink::new`].
#[derive(Clone, Copy)]
pub struct LinkParts<'a> {
    pub api: &'a Url,
    pub invite: &'a str,
    pub expires_at: u64,
    pub control: Option<&'a Url>,
    pub key: Option<&'a str>,
    pub ca_fingerprint: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PairingLinkError {
    #[error("This is not a Subspace pairing link.")]
    NotPairingLink,
    #[error("The pairing link is longer than the allowed size.")]
    TooLarge,
    #[error("The pairing link has a field without a value.")]
    MalformedField,
    #[error("The pairing link has an empty field.")]
    EmptyField,
    #[error("The pairing link has a malformed percent escape or text that is not UTF-8.")]
    InvalidEncoding,
    #[error("The pairing link has an unknown version.")]
    UnknownVersion,
    #[error("The pairing link has no `{0}` field.")]
    MissingField(&'static str),
    #[error("The pairing link repeats the `{0}` field.")]
    DuplicateField(&'static str),
    #[error("The pairing link has a field it does not know.")]
    UnknownField,
    #[error("The pairing link's API address must be an HTTPS origin in canonical form.")]
    InvalidApi,
    #[error("The pairing link's API address must use HTTPS.")]
    InsecureApi,
    #[error("The pairing link's invite is not a valid pairing invite.")]
    InvalidInvite,
    #[error("The pairing link's expiry is not a Unix time in seconds.")]
    InvalidExpiry,
    #[error("The pairing link's coordinator address must be an HTTPS origin in canonical form.")]
    InvalidControl,
    #[error("The pairing link's coordinator address must use HTTPS.")]
    InsecureControl,
    #[error("The pairing link has a Headscale key but no coordinator address.")]
    KeyWithoutControl,
    #[error("The pairing link's Headscale key must be printable ASCII without spaces.")]
    InvalidKey,
    #[error("The pairing link's CA fingerprint must be 64 hexadecimal digits.")]
    InvalidFingerprint,
}

impl PairingLink {
    /// Checks each value and builds the link. The API and coordinator URLs
    /// contribute their origin: an `api` path must be empty, `/` or `/api`
    /// (`/api` is dropped), and a coordinator path must be empty or `/`.
    /// Userinfo, query, fragment and port 0 are rejected for both, and a
    /// non-ASCII host is already punycode in a `Url`.
    /// Rejects a link whose encoding is longer than [`MAX_LINK_BYTES`].
    pub fn new(parts: LinkParts<'_>) -> Result<Self, PairingLinkError> {
        let checked = validate_parts(parts)?;
        ensure_encoded_size(&checked)?;
        Ok(checked.into_link())
    }

    pub(super) fn build(parts: LinkParts<'_>) -> Result<Self, PairingLinkError> {
        Ok(validate_parts(parts)?.into_link())
    }

    /// Parses a link. Checks the text strictly, so `api` and `control` must be
    /// written in canonical form, and leaves the expiry to the caller; see
    /// [`Self::is_expired`].
    pub fn parse(link: &str) -> Result<Self, PairingLinkError> {
        fields::Fields::read(link)?.validate()
    }

    /// Encodes the link. The result holds the invite and key, so it is redacted
    /// in `Debug` and must be exposed explicitly for a QR code or the clipboard.
    /// Reserved characters are percent-encoded, so `?` becomes `%3F`.
    pub fn encode(&self) -> Secret {
        encode_parts(LinkParts {
            api: &self.api,
            invite: self.invite.expose(),
            expires_at: self.expires_at,
            control: self.control.as_ref(),
            key: self.key.as_ref().map(Secret::expose),
            ca_fingerprint: self.ca_fingerprint.as_deref(),
        })
    }

    // qual:allow(dry, boilerplate) reason: "Getters keep the fields private, so only new and parse build a link and every value is checked."
    pub fn api(&self) -> &Url {
        &self.api
    }

    // qual:allow(dry, boilerplate) reason: "Getters keep the fields private, so only new and parse build a link and every value is checked."
    pub fn invite(&self) -> &Secret {
        &self.invite
    }

    /// Unix seconds at which the invite expires.
    // qual:allow(dry, boilerplate) reason: "Getters keep the fields private, so only new and parse build a link and every value is checked."
    pub fn expires_at(&self) -> u64 {
        self.expires_at
    }

    pub fn control(&self) -> Option<&Url> {
        self.control.as_ref()
    }

    pub fn key(&self) -> Option<&Secret> {
        self.key.as_ref()
    }

    /// The SHA-256 of the private root certificate's DER encoding, as lowercase hex.
    pub fn ca_fingerprint(&self) -> Option<&str> {
        self.ca_fingerprint.as_deref()
    }

    // qual:api — the app checks a scanned link with it; no production caller in this crate yet.
    /// Whether the device should stop: more than [`EXPIRY_SKEW_SECONDS`] past `exp`.
    pub fn is_expired(&self, now: u64) -> bool {
        now > self.expires_at.saturating_add(EXPIRY_SKEW_SECONDS)
    }

    // qual:api — the pairing flows call it before they ask for an invite; no production caller in this crate yet.
    /// Whether `exp` is no further ahead of `now` than a day allows, that is
    /// `exp <= now + MAX_EXPIRY_AHEAD_SECONDS`. A link further ahead than that
    /// is malformed or its clock is wrong.
    pub fn is_plausible(&self, now: u64) -> bool {
        self.expires_at <= now.saturating_add(MAX_EXPIRY_AHEAD_SECONDS)
    }
}

struct ValidatedParts<'a> {
    api: Url,
    invite: &'a str,
    expires_at: u64,
    control: Option<Url>,
    key: Option<&'a str>,
    ca_fingerprint: Option<String>,
}

impl ValidatedParts<'_> {
    fn as_parts(&self) -> LinkParts<'_> {
        LinkParts {
            api: &self.api,
            invite: self.invite,
            expires_at: self.expires_at,
            control: self.control.as_ref(),
            key: self.key,
            ca_fingerprint: self.ca_fingerprint.as_deref(),
        }
    }

    fn into_link(self) -> PairingLink {
        PairingLink {
            api: self.api,
            invite: Secret::new(self.invite),
            expires_at: self.expires_at,
            control: self.control,
            key: self.key.map(Secret::new),
            ca_fingerprint: self.ca_fingerprint,
        }
    }
}

fn validate_parts(parts: LinkParts<'_>) -> Result<ValidatedParts<'_>, PairingLinkError> {
    ensure_key_fits(parts.key)?;
    let api = values::api_origin(parts.api)?;
    let invite = values::parse_invite(parts.invite)?;
    let control = parts.control.map(values::control_origin).transpose()?;
    let key = parts.key.map(values::parse_key).transpose()?;
    let ca_fingerprint = parts
        .ca_fingerprint
        .map(values::parse_fingerprint)
        .transpose()?;
    values::require_control_for_key(key.is_some(), control.is_some())?;
    Ok(ValidatedParts {
        api,
        invite,
        expires_at: parts.expires_at,
        control,
        key,
        ca_fingerprint,
    })
}

fn ensure_key_fits(key: Option<&str>) -> Result<(), PairingLinkError> {
    if key.is_some_and(|key| key.len() > MAX_LINK_BYTES) {
        return Err(PairingLinkError::TooLarge);
    }
    Ok(())
}

fn ensure_encoded_size(parts: &ValidatedParts<'_>) -> Result<(), PairingLinkError> {
    ensure_size(encode_parts(parts.as_parts()).expose().len())
}

fn ensure_size(encoded_len: usize) -> Result<(), PairingLinkError> {
    if encoded_len > MAX_LINK_BYTES {
        return Err(PairingLinkError::TooLarge);
    }
    Ok(())
}

fn encode_parts(parts: LinkParts<'_>) -> Secret {
    let mut fields = form_urlencoded::Serializer::new(String::new());
    fields
        .append_pair("v", VERSION)
        .append_pair("api", &origin_text(parts.api))
        .append_pair("invite", parts.invite)
        .append_pair("exp", &parts.expires_at.to_string());
    append_optional(
        &mut fields,
        "control",
        parts.control.map(origin_text).as_deref(),
    );
    append_optional(&mut fields, "key", parts.key);
    append_optional(&mut fields, "ca", parts.ca_fingerprint);
    Secret::new(format!("{PREFIX}{}", fields.finish()))
}

fn origin_text(url: &Url) -> String {
    url.origin().ascii_serialization()
}

fn append_optional(
    fields: &mut form_urlencoded::Serializer<String>,
    name: &str,
    value: Option<&str>,
) {
    if let Some(value) = value {
        fields.append_pair(name, value);
    }
}

impl fmt::Debug for PairingLink {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairingLink")
            .field("api", &origin_text(&self.api))
            .field("control", &self.control.as_ref().map(origin_text))
            .field("invite", &Redacted)
            .field("key", &self.key.as_ref().map(|_| Redacted))
            .field("expires_at", &self.expires_at)
            .field("ca_fingerprint", &self.ca_fingerprint)
            .finish()
    }
}

impl fmt::Debug for LinkParts<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LinkParts")
            .field("api", &origin_text(self.api))
            .field("invite", &Redacted)
            .field("expires_at", &self.expires_at)
            .field("control", &self.control.map(origin_text))
            .field("key", &self.key.map(|_| Redacted))
            .field("ca_fingerprint", &self.ca_fingerprint.is_some())
            .finish()
    }
}

struct Redacted;

impl fmt::Debug for Redacted {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("***")
    }
}

#[cfg(test)]
mod tests;
