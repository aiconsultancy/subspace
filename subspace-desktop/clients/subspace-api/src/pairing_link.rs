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
//! Errors are reported in this order: the raw length (`TooLarge`); the prefix
//! (`NotPairingLink`); then each field in the order it appears in the link,
//! checking in turn that it is not empty (`EmptyField`), that it has a `=`
//! (`MalformedField`), that its name and then its value decode
//! (`InvalidEncoding`), that its name is known (`UnknownField`) and that it is
//! not repeated (`DuplicateField`); then `v`, which is checked for presence
//! (`MissingField`) and then version (`UnknownVersion`); then `api`, `invite`
//! and `exp`, each checked for presence (`MissingField`) and then validity, and
//! then `control`, `key` and `ca`, each checked for validity when present,
//! using the field's own error; then a `key` without a `control`
//! (`KeyWithoutControl`); then the encoded length (`TooLarge`).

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
    /// contribute their origin: a path on `api` is dropped, and a coordinator
    /// path must be empty or `/`. Userinfo, query, fragment and port 0 are
    /// rejected for both, and a non-ASCII host is already punycode in a `Url`.
    /// Rejects a link whose encoding would be longer than [`MAX_LINK_BYTES`].
    pub fn new(parts: LinkParts<'_>) -> Result<Self, PairingLinkError> {
        let api = values::api_origin(parts.api)?;
        let invite = values::parse_invite(parts.invite)?;
        let control = parts.control.map(values::control_origin).transpose()?;
        let key = parts.key.map(values::parse_key).transpose()?;
        let ca_fingerprint = parts
            .ca_fingerprint
            .map(values::parse_fingerprint)
            .transpose()?;
        values::require_control_for_key(key.is_some(), control.is_some())?;
        let link = Self {
            api,
            invite: Secret::new(invite),
            expires_at: parts.expires_at,
            control,
            key: key.map(Secret::new),
            ca_fingerprint,
        };
        ensure_size(link.encoded_size())?;
        Ok(link)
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
        let mut fields = form_urlencoded::Serializer::new(String::new());
        fields
            .append_pair("v", VERSION)
            .append_pair("api", &origin_text(&self.api))
            .append_pair("invite", self.invite.expose())
            .append_pair("exp", &self.expires_at.to_string());
        append_optional(
            &mut fields,
            "control",
            self.control.as_ref().map(origin_text).as_deref(),
        );
        append_optional(&mut fields, "key", self.key.as_ref().map(Secret::expose));
        append_optional(&mut fields, "ca", self.ca_fingerprint.as_deref());
        Secret::new(format!("{PREFIX}{}", fields.finish()))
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

    /// The length of [`Self::encode`]'s output, computed without building it.
    fn encoded_size(&self) -> usize {
        let api = origin_text(&self.api);
        let expires_at = self.expires_at.to_string();
        let control = self
            .control
            .as_ref()
            .map_or(0, |control| field_size("control", &origin_text(control)));
        let key = self
            .key
            .as_ref()
            .map_or(0, |key| field_size("key", key.expose()));
        let ca = self
            .ca_fingerprint
            .as_deref()
            .map_or(0, |ca| field_size("ca", ca));
        PREFIX.len()
            + field_size("v", VERSION)
            + field_size("api", &api)
            + field_size("invite", self.invite.expose())
            + field_size("exp", &expires_at)
            + control
            + key
            + ca
            - 1
    }
}

/// The bytes one field adds to the fragment: its name, `=`, its encoded value
/// and the `&` that follows it (the last `&` is removed by the caller).
fn field_size(name: &str, value: &str) -> usize {
    name.len() + 1 + encoded_len(value) + 1
}

/// The length of `value` once encoded as a form value. Letters, digits and
/// `*-._` stay, a space becomes `+`, and every other byte becomes `%XX`.
fn encoded_len(value: &str) -> usize {
    value.bytes().map(encoded_byte_len).sum()
}

const PERCENT_ENCODED_LEN: usize = 3;

fn encoded_byte_len(byte: u8) -> usize {
    if byte.is_ascii_alphanumeric() || matches!(byte, b'*' | b'-' | b'.' | b'_' | b' ') {
        1
    } else {
        PERCENT_ENCODED_LEN
    }
}

fn ensure_size(encoded_len: usize) -> Result<(), PairingLinkError> {
    if encoded_len > MAX_LINK_BYTES {
        return Err(PairingLinkError::TooLarge);
    }
    Ok(())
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
            .field("ca_fingerprint", &self.ca_fingerprint)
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
