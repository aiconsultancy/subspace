//! The desktop's GPUI readiness callback and the account check that uses it.

use gpui_kit::App;
use subspace_framework::core::Secret;

use super::{ACCOUNT, Account, generation};
use crate::Error;

/// Installs the trusted desktop account callbacks before the API-backed Spaces start.
/// The readiness callback reads local state and must not acquire a token.
pub fn use_native_account(
    generation: impl Fn() -> u64 + Send + Sync + 'static,
    ready_generation: fn(&App) -> Option<u64>,
    token: impl Fn() -> Result<Secret, Error> + Send + Sync + 'static,
) {
    let _ = ACCOUNT.set(Account {
        generation: Box::new(generation),
        ready_generation: Some(ready_generation),
        token: Box::new(token),
    });
}

/// Whether the product has a usable session for this client's account
/// generation. A NETT client's lease also names its organisation, so it is
/// compared with the current lease as a whole.
pub(crate) fn ready(cx: &App, lease: Option<u64>) -> bool {
    ACCOUNT.get().is_some_and(|account| {
        account.ready_generation.is_some_and(|ready_generation| {
            ready_generation(cx).is_some_and(|ready| {
                (account.generation)() == ready && lease.is_some() && lease == generation()
            })
        })
    })
}
