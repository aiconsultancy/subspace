//! The desktop product's policy for connections supplied by the account.

use std::sync::OnceLock;

static ACCOUNT_CONNECTIONS_ONLY: OnceLock<()> = OnceLock::new();

/// Selects account-managed connection settings before the Spaces start.
pub fn configure_account_connections_only() {
    ACCOUNT_CONNECTIONS_ONLY.get_or_init(|| ());
}

/// Whether this product uses only account-managed connection settings.
pub fn account_connections_only() -> bool {
    ACCOUNT_CONNECTIONS_ONLY.get().is_some()
}
