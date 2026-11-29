#[derive(Clone, Copy)]
pub(super) struct DownloadLimit(u64);

pub(super) use subspace_framework::core::config::DEFAULT_PACKAGE_DOWNLOAD_LIMIT_MIB as DEFAULT_MIB;
use subspace_framework::core::config::MAX_PACKAGE_DOWNLOAD_LIMIT_MIB as MAX_MIB;
const BYTES_PER_MIB: u64 = 1024 * 1024;

impl DownloadLimit {
    pub(super) fn new(mib: u64) -> Result<Self, String> {
        if !(1..=MAX_MIB).contains(&mib) {
            return Err(
                "github.packageDownloadLimitMiB must be an integer from 1 through 1024.".into(),
            );
        }
        Ok(Self(mib))
    }

    pub(super) fn bytes(self) -> u64 {
        self.0 * BYTES_PER_MIB
    }

    pub(super) fn check(self, observed: u64) -> Result<(), String> {
        if observed > self.bytes() {
            return Err(format!(
                "ZIP is at least {:.6} MiB ({observed} bytes), exceeding the configured {} MiB limit. Change github.packageDownloadLimitMiB (1 through 1024) to allow a larger download.",
                observed as f64 / BYTES_PER_MIB as f64,
                self.0,
            ));
        }
        Ok(())
    }
}
