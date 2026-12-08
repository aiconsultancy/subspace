//! keyring's v1 stores: macOS Keychain, Windows Credential Manager and the
//! Secret Service. iOS never reaches this module.

use std::collections::HashMap;

use super::{KeychainError, StoreError, target_of};

pub(super) fn get(service: &str, account: &str) -> Result<String, StoreError> {
    Ok(entry(service, account)?.get_password()?)
}

pub(super) fn set_text(service: &str, account: &str, value: &str) -> Result<(), StoreError> {
    Ok(entry(service, account)?.set_password(value)?)
}

pub(super) fn set_bytes(service: &str, account: &str, value: &[u8]) -> Result<(), StoreError> {
    Ok(entry(service, account)?.set_secret(value)?)
}

pub(super) fn delete(service: &str, account: &str) -> Result<(), StoreError> {
    Ok(entry(service, account)?.delete_credential()?)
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
        .filter_map(|entry| target_of(entry.get_attributes()))
        .collect())
}

fn entry(service: &str, account: &str) -> Result<keyring::v1::Entry, StoreError> {
    Ok(keyring::v1::Entry::new(service, account)?)
}
