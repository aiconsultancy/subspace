//! keyring's v1 stores: macOS Keychain, Windows Credential Manager and the
//! Secret Service. iOS never reaches this module.

use std::collections::HashMap;

use super::{KeychainError, StoreError, target_of};

pub(super) fn get(service: &str, account: &str) -> Result<String, StoreError> {
    entry(service, account)?
        .get_password()
        .map_err(StoreError::from)
}

pub(super) fn set_text(service: &str, account: &str, value: &str) -> Result<(), StoreError> {
    entry(service, account)?
        .set_password(value)
        .map_err(StoreError::from)
}

pub(super) fn set_bytes(service: &str, account: &str, value: &[u8]) -> Result<(), StoreError> {
    entry(service, account)?
        .set_secret(value)
        .map_err(StoreError::from)
}

pub(super) fn delete(service: &str, account: &str) -> Result<(), StoreError> {
    entry(service, account)?
        .delete_credential()
        .map_err(StoreError::from)
}

/// Windows Credential Manager only, the one store whose secrets are split:
/// its search matches `pattern` against every target name. A found credential
/// whose name cannot be read is left out.
pub(super) fn find(pattern: &str) -> Result<Vec<String>, KeychainError> {
    keyring::v1::Entry::store_status()
        .as_ref()
        .map_err(|_| KeychainError)?;
    let found = keyring_core::Entry::search(&HashMap::from([("pattern", pattern)]))
        .map_err(|_| KeychainError)?;
    Ok(found
        .iter()
        .filter_map(|entry| target_of(entry.get_attributes().map_err(StoreError::from)))
        .collect())
}

fn entry(service: &str, account: &str) -> Result<keyring::v1::Entry, StoreError> {
    keyring::v1::Entry::new(service, account).map_err(StoreError::from)
}

#[cfg(test)]
pub(super) const KIND: super::StoreKind = super::StoreKind::V1;

impl From<keyring::v1::Error> for StoreError {
    fn from(error: keyring::v1::Error) -> Self {
        match error {
            keyring::v1::Error::NoEntry => Self::NoEntry,
            keyring::v1::Error::BadEncoding(bytes) => Self::BadEncoding(bytes),
            _ => Self::Other,
        }
    }
}
