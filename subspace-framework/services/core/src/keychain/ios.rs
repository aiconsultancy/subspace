//! iOS has one secure store, the protected data store. keyring's `v1` API
//! rejects iOS, so entries are built directly from that store instead of
//! installing it as keyring-core's process-wide default.
//!
//! Entries use `after-first-unlock-this-device-only`, so token renewal works
//! while the device is locked after its first unlock, and the items never go
//! into backups or move to another device.
//!
//! A round trip from a signed app on a device is still unverified; the
//! simulator and a host build only prove that the code compiles.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock};

use apple_native_keyring_store::protected::Store;
use keyring_core::api::CredentialStoreApi;

use super::{KeychainError, StoreError};

static STORE: LazyLock<Option<Arc<Store>>> = LazyLock::new(|| Store::new().ok());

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

/// The protected store does not implement search. Nothing on iOS splits a
/// secret, so this is never called there.
pub(super) fn find(_pattern: &str) -> Result<Vec<String>, KeychainError> {
    Err(KeychainError)
}

fn entry(service: &str, account: &str) -> Result<keyring_core::Entry, StoreError> {
    let store = STORE.as_ref().ok_or(StoreError::Other)?;
    let modifiers = HashMap::from([("access-policy", "after-first-unlock-this-device-only")]);
    Ok(store.build(service, account, Some(&modifiers))?)
}
