//! iOS has one secure store, the protected data store. keyring's `v1` API
//! rejects iOS, so entries are created through keyring-core after this store
//! is installed as its default.
//!
//! A round trip from a signed app on a device is still unverified; the
//! simulator and a host build only prove that the code compiles.

use std::sync::OnceLock;

use super::{KeychainError, StoreError};

/// The protected store is process-wide state in keyring-core, so install it
/// once and remember whether that worked.
static STORE: OnceLock<Result<(), KeychainError>> = OnceLock::new();

fn install() -> Result<(), KeychainError> {
    *STORE.get_or_init(|| {
        let store =
            apple_native_keyring_store::protected::Store::new().map_err(|_| KeychainError)?;
        keyring_core::set_default_store(store);
        Ok(())
    })
}

pub(super) fn get(service: &str, account: &str) -> Result<String, StoreError> {
    install().map_err(|_| StoreError::Other)?;
    entry(service, account)?
        .get_password()
        .map_err(StoreError::from)
}

pub(super) fn set_text(service: &str, account: &str, value: &str) -> Result<(), StoreError> {
    install().map_err(|_| StoreError::Other)?;
    entry(service, account)?
        .set_password(value)
        .map_err(StoreError::from)
}

pub(super) fn set_bytes(service: &str, account: &str, value: &[u8]) -> Result<(), StoreError> {
    install().map_err(|_| StoreError::Other)?;
    entry(service, account)?
        .set_secret(value)
        .map_err(StoreError::from)
}

pub(super) fn delete(service: &str, account: &str) -> Result<(), StoreError> {
    install().map_err(|_| StoreError::Other)?;
    entry(service, account)?
        .delete_credential()
        .map_err(StoreError::from)
}

/// The protected store does not implement search. Nothing on iOS splits a
/// secret, so this is never called there.
pub(super) fn find(_pattern: &str) -> Result<Vec<String>, KeychainError> {
    Err(KeychainError)
}

fn entry(service: &str, account: &str) -> Result<keyring_core::Entry, StoreError> {
    keyring_core::Entry::new(service, account).map_err(StoreError::from)
}

#[cfg(test)]
pub(super) const KIND: super::StoreKind = super::StoreKind::Protected;

impl From<keyring_core::Error> for StoreError {
    fn from(error: keyring_core::Error) -> Self {
        match error {
            keyring_core::Error::NoEntry => Self::NoEntry,
            keyring_core::Error::BadEncoding(bytes) => Self::BadEncoding(bytes),
            _ => Self::Other,
        }
    }
}
