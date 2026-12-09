use std::sync::Arc;
use subspace_api_client::pairing_link::{
    PairingLink as SharedPairingLink, PairingLinkError as SharedError,
};
use subspace_client_route as _;
use subspace_issues_core as _;

uniffi::setup_scaffolding!();

#[derive(uniffi::Record)]
pub struct PairingLink {
    pub api: String,
    pub expires_at: u64,
    pub control: Option<String>,
    pub ca_fingerprint: Option<String>,
    /// Move directly into the iOS Keychain; do not log or persist elsewhere.
    pub secrets: Arc<PairingSecrets>,
}

#[derive(uniffi::Object)]
pub struct PairingSecrets {
    invite: String,
    key: Option<String>,
}

#[uniffi::export]
impl PairingSecrets {
    pub fn expose_invite(&self) -> String {
        self.invite.clone()
    }

    pub fn expose_key(&self) -> Option<String> {
        self.key.clone()
    }
}

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum PairingLinkError {
    #[error("Not a pairing link")]
    NotPairingLink,
    #[error("Pairing link too large")]
    TooLarge,
    #[error("Malformed field")]
    MalformedField,
    #[error("Empty field")]
    EmptyField,
    #[error("Invalid encoding")]
    InvalidEncoding,
    #[error("Unknown version")]
    UnknownVersion,
    #[error("Missing required field")]
    MissingField,
    #[error("Duplicate field")]
    DuplicateField,
    #[error("Unknown field")]
    UnknownField,
    #[error("Invalid API address")]
    InvalidApi,
    #[error("Insecure API address")]
    InsecureApi,
    #[error("Invalid invite")]
    InvalidInvite,
    #[error("Invalid expiry")]
    InvalidExpiry,
    #[error("Invalid coordinator address")]
    InvalidControl,
    #[error("Insecure coordinator address")]
    InsecureControl,
    #[error("Key requires coordinator")]
    KeyWithoutControl,
    #[error("Invalid key")]
    InvalidKey,
    #[error("Invalid fingerprint")]
    InvalidFingerprint,
}

impl From<SharedError> for PairingLinkError {
    fn from(error: SharedError) -> Self {
        match error {
            SharedError::NotPairingLink => Self::NotPairingLink,
            SharedError::TooLarge => Self::TooLarge,
            SharedError::MalformedField => Self::MalformedField,
            SharedError::EmptyField => Self::EmptyField,
            SharedError::InvalidEncoding => Self::InvalidEncoding,
            SharedError::UnknownVersion => Self::UnknownVersion,
            SharedError::MissingField(_) => Self::MissingField,
            SharedError::DuplicateField(_) => Self::DuplicateField,
            SharedError::UnknownField => Self::UnknownField,
            SharedError::InvalidApi => Self::InvalidApi,
            SharedError::InsecureApi => Self::InsecureApi,
            SharedError::InvalidInvite => Self::InvalidInvite,
            SharedError::InvalidExpiry => Self::InvalidExpiry,
            SharedError::InvalidControl => Self::InvalidControl,
            SharedError::InsecureControl => Self::InsecureControl,
            SharedError::KeyWithoutControl => Self::KeyWithoutControl,
            SharedError::InvalidKey => Self::InvalidKey,
            SharedError::InvalidFingerprint => Self::InvalidFingerprint,
        }
    }
}

#[uniffi::export]
pub fn parse_pairing_link(link: String) -> Result<PairingLink, PairingLinkError> {
    let parsed = SharedPairingLink::parse(&link).map_err(PairingLinkError::from)?;
    Ok(PairingLink {
        api: parsed.api().origin().ascii_serialization(),
        expires_at: parsed.expires_at(),
        control: parsed
            .control()
            .map(|url| url.origin().ascii_serialization()),
        ca_fingerprint: parsed.ca_fingerprint().map(str::to_owned),
        secrets: Arc::new(PairingSecrets {
            invite: parsed.invite().expose().to_owned(),
            key: parsed.key().map(|secret| secret.expose().to_owned()),
        }),
    })
}

#[uniffi::export]
pub fn pairing_link_is_expired(link: &PairingLink, now: u64) -> bool {
    now > link.expires_at.saturating_add(300)
}

#[uniffi::export]
pub fn pairing_link_is_plausible(link: &PairingLink, now: u64) -> bool {
    link.expires_at <= now.saturating_add(86_400)
}

#[uniffi::export]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

#[cfg(test)]
mod tests {
    use super::{PairingLinkError, parse_pairing_link};
    use serde_json::Value;

    #[test]
    fn parses_shared_valid_and_invalid_vectors() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../subspace-desktop/clients/subspace-api/tests/pairing_link_vectors.json"
        ))
        .unwrap();
        let valid = vectors["valid"][0]["link"].as_str().unwrap().to_owned();
        let parsed = parse_pairing_link(valid).unwrap();
        assert_eq!(parsed.api, "https://example.com");

        let invalid = vectors["invalid"][0]["link"].as_str().unwrap().to_owned();
        assert!(matches!(
            parse_pairing_link(invalid),
            Err(PairingLinkError::NotPairingLink)
        ));
    }
}
