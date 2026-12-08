//! The system credential store: the macOS Keychain, Windows Credential
//! Manager or the Secret Service. On iOS it is the protected data store, the
//! only secure store there. Never a file fallback, and no error carries the
//! provider's details.
//!
//! One Windows credential holds at most 1,280 UTF-16 code units, so on Windows
//! a longer secret is split across several credentials (the private `split`
//! module describes how). A secret that fits is still one credential under
//! the account's name, as earlier builds wrote it. The other stores have no
//! such limit and keep every secret as one item, unchanged.
//!
//! A signed-app round trip on iOS is still unverified: the simulator and a
//! host build prove only that the protected-store code compiles.

#[cfg(target_os = "ios")]
mod ios;
#[cfg(not(target_os = "ios"))]
mod native;
mod split;

#[cfg(target_os = "ios")]
use ios as platform;
#[cfg(not(target_os = "ios"))]
use native as platform;

#[cfg(not(target_os = "ios"))]
use std::collections::HashMap;

use std::sync::{Mutex, MutexGuard};

use zeroize::Zeroizing;

use crate::Secret;
use crate::vault::lock;
use split::Limits;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("The credential store is unavailable. Unlock your system keychain and try again.")]
pub struct KeychainError;

/// Where one stored item holds too little for a long secret, how much it holds.
const LIMITS: Option<Limits> = if cfg!(windows) {
    Some(Limits::WINDOWS)
} else {
    None
};

/// Serialises split loads, saves and deletes in this process, so a load
/// never reads a manifest whose chunks a save is deleting.
static SPLIT: Mutex<()> = Mutex::new(());

/// The secrets of one service name, one per account.
pub struct Keychain {
    service: String,
}

impl Keychain {
    /// Use a stable product/channel namespace to keep independent apps separate.
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }

    pub fn load(&self, account: &str) -> Result<Option<Secret>, KeychainError> {
        let _split = serialise();
        split::load(&System(&self.service), LIMITS, account).map(|value| value.map(Secret::new))
    }

    pub fn save(&self, account: &str, secret: &Secret) -> Result<(), KeychainError> {
        let _split = serialise();
        split::save(&System(&self.service), LIMITS, account, secret.expose())
    }

    /// Deletes the account's secret; a missing one is not an error.
    pub fn delete(&self, account: &str) -> Result<(), KeychainError> {
        let _split = serialise();
        split::delete(&System(&self.service), LIMITS, account)
    }
}

/// The split lock, where secrets are split.
fn serialise() -> Option<MutexGuard<'static, ()>> {
    LIMITS.map(|_| lock(&SPLIT))
}

/// What one stored item holds: text, as [`Store::set_text`] writes it, or
/// bytes that are not text, as only [`Store::set_bytes`] writes them.
enum Item {
    Text(String),
    Bytes(Zeroizing<Vec<u8>>),
}

/// One stored item per account name, under one service.
trait Store {
    fn service(&self) -> &str;
    fn get(&self, account: &str) -> Result<Option<Item>, KeychainError>;
    fn set_text(&self, account: &str, value: &str) -> Result<(), KeychainError>;
    fn set_bytes(&self, account: &str, value: &[u8]) -> Result<(), KeychainError>;
    /// Deletes the account's item; a missing one is not an error.
    fn delete(&self, account: &str) -> Result<(), KeychainError>;
    /// The target names, `<account>.<service>` as the store holds them, of
    /// every item whose target name matches the regular expression `pattern`.
    fn find(&self, pattern: &str) -> Result<Vec<String>, KeychainError>;
}

/// An error from the platform store, reduced to what the keychain reports.
#[derive(Debug)]
enum StoreError {
    NoEntry,
    BadEncoding(Vec<u8>),
    Other,
}

// keyring's `v1` API re-exports keyring-core's error type, so both platform
// modules share this one conversion.
impl From<keyring_core::Error> for StoreError {
    fn from(error: keyring_core::Error) -> Self {
        match error {
            keyring_core::Error::NoEntry => Self::NoEntry,
            keyring_core::Error::BadEncoding(bytes) => Self::BadEncoding(bytes),
            _ => Self::Other,
        }
    }
}

/// The system credential store, under one service name.
struct System<'a>(&'a str);

impl Store for System<'_> {
    fn service(&self) -> &str {
        self.0
    }

    fn get(&self, account: &str) -> Result<Option<Item>, KeychainError> {
        item(platform::get(self.0, account))
    }

    fn set_text(&self, account: &str, value: &str) -> Result<(), KeychainError> {
        platform::set_text(self.0, account, value).map_err(|_| KeychainError)
    }

    fn set_bytes(&self, account: &str, value: &[u8]) -> Result<(), KeychainError> {
        platform::set_bytes(self.0, account, value).map_err(|_| KeychainError)
    }

    fn delete(&self, account: &str) -> Result<(), KeychainError> {
        optional(platform::delete(self.0, account)).map(|_| ())
    }

    fn find(&self, pattern: &str) -> Result<Vec<String>, KeychainError> {
        platform::find(pattern)
    }
}

/// A read item: text, or bytes the store could not read as text.
fn item(result: Result<String, StoreError>) -> Result<Option<Item>, KeychainError> {
    match result {
        Ok(text) => Ok(Some(Item::Text(text))),
        Err(StoreError::BadEncoding(bytes)) => Ok(Some(Item::Bytes(Zeroizing::new(bytes)))),
        Err(StoreError::NoEntry) => Ok(None),
        Err(StoreError::Other) => Err(KeychainError),
    }
}

fn optional<T>(result: Result<T, StoreError>) -> Result<Option<T>, KeychainError> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(StoreError::NoEntry) => Ok(None),
        Err(StoreError::Other | StoreError::BadEncoding(_)) => Err(KeychainError),
    }
}

/// A found credential's target name, unless it cannot be read.
#[cfg(not(target_os = "ios"))]
fn target_of(attributes: keyring_core::Result<HashMap<String, String>>) -> Option<String> {
    attributes.ok()?.remove("target_name")
}

#[cfg(test)]
mod tests;
