use crate::Secret;

pub const DEFAULT_PACKAGE_DOWNLOAD_LIMIT_MIB: u64 = 300;
pub const MAX_PACKAGE_DOWNLOAD_LIMIT_MIB: u64 = 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GitHub {
    pub token: Option<Secret>,
    /// Archive bytes only; sparse Git uses runtime and selected-content budgets.
    pub package_download_limit_mib: u64,
}

impl Default for GitHub {
    fn default() -> Self {
        Self {
            token: None,
            package_download_limit_mib: DEFAULT_PACKAGE_DOWNLOAD_LIMIT_MIB,
        }
    }
}
