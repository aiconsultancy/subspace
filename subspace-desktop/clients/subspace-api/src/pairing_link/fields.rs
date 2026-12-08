//! Splits the fragment into its fields and decodes each one strictly.

use super::{LinkParts, MAX_LINK_BYTES, PREFIX, PairingLink, PairingLinkError, VERSION};

const HEX_RADIX: u32 = 16;

#[derive(Default)]
pub(super) struct Fields {
    version: Option<String>,
    api: Option<String>,
    invite: Option<String>,
    expires_at: Option<String>,
    control: Option<String>,
    key: Option<String>,
    ca: Option<String>,
}

impl Fields {
    pub(super) fn read(link: &str) -> Result<Self, PairingLinkError> {
        if link.len() > MAX_LINK_BYTES {
            return Err(PairingLinkError::TooLarge);
        }
        let fragment = link
            .strip_prefix(PREFIX)
            .ok_or(PairingLinkError::NotPairingLink)?;
        fragment
            .split('&')
            .try_fold(Self::default(), Self::insert_segment)
    }

    pub(super) fn validate(self) -> Result<PairingLink, PairingLinkError> {
        check_version(required(&self.version, "v")?)?;
        PairingLink::new(LinkParts {
            api: required(&self.api, "api")?,
            invite: required(&self.invite, "invite")?,
            expires_at: parse_expiry(required(&self.expires_at, "exp")?)?,
            control: self.control.as_deref(),
            key: self.key.as_deref(),
            ca_fingerprint: self.ca.as_deref(),
        })
    }

    fn insert_segment(mut self, segment: &str) -> Result<Self, PairingLinkError> {
        let (name, value) = split_segment(segment)?;
        let name = decode_component(name)?;
        let value = decode_component(value)?;
        let (field, slot) = self.slot(&name).ok_or(PairingLinkError::UnknownField)?;
        store(field, slot, value)?;
        Ok(self)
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

fn split_segment(segment: &str) -> Result<(&str, &str), PairingLinkError> {
    if segment.is_empty() {
        return Err(PairingLinkError::EmptyField);
    }
    segment
        .split_once('=')
        .ok_or(PairingLinkError::MalformedField)
}

/// Decodes one name or value. `+` is a space and `%XX` is a byte; anything else
/// malformed, and any decoded text that is not UTF-8, is an error.
fn decode_component(raw: &str) -> Result<String, PairingLinkError> {
    let mut bytes = raw.bytes();
    let mut decoded = Vec::with_capacity(raw.len());
    while let Some(byte) = bytes.next() {
        match byte {
            b'+' => decoded.push(b' '),
            b'%' => decoded.push(escape(bytes.next(), bytes.next())?),
            other => decoded.push(other),
        }
    }
    String::from_utf8(decoded).map_err(|_| PairingLinkError::InvalidEncoding)
}

fn escape(high: Option<u8>, low: Option<u8>) -> Result<u8, PairingLinkError> {
    let digits = [
        high.ok_or(PairingLinkError::InvalidEncoding)?,
        low.ok_or(PairingLinkError::InvalidEncoding)?,
    ];
    if !digits.iter().all(u8::is_ascii_hexdigit) {
        return Err(PairingLinkError::InvalidEncoding);
    }
    let text = std::str::from_utf8(&digits).map_err(|_| PairingLinkError::InvalidEncoding)?;
    u8::from_str_radix(text, HEX_RADIX).map_err(|_| PairingLinkError::InvalidEncoding)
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

fn parse_expiry(value: &str) -> Result<u64, PairingLinkError> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(PairingLinkError::InvalidExpiry);
    }
    value.parse().map_err(|_| PairingLinkError::InvalidExpiry)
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
