//! Serialize separately opened writers and processes with the standard OS lock.

use std::fs::File;
use std::io;
use std::path::Path;
use std::sync::Arc;

use super::files;

pub(super) fn acquire(live: &Path) -> io::Result<File> {
    let file = open_lock_file(live)?;
    file.lock()?;
    Ok(file)
}

pub(super) fn open_lock_file(live: &Path) -> io::Result<File> {
    let path = files::suffixed(live, ".run-day-v1.lock");
    files::open_private(&path)
}

pub(super) struct LockGuard(Arc<File>);

impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

pub(super) fn hold(file: Arc<File>) -> io::Result<LockGuard> {
    file.lock()?;
    Ok(LockGuard(file))
}

/// Acquires the lock on `slot` and verifies the open lockfile still matches the
/// live `.run-day-v1.lock` path, reopening if another actor replaced or unlinked it.
pub(super) fn hold_verified(live: &Path, slot: &mut Arc<File>) -> io::Result<LockGuard> {
    const MAX_REOPEN: usize = 8;
    let lock_path = files::suffixed(live, ".run-day-v1.lock");
    for _ in 0..MAX_REOPEN {
        slot.lock()?;
        if files::matches_path(slot, &lock_path).unwrap_or(false) {
            return Ok(LockGuard(Arc::clone(slot)));
        }
        let _ = slot.unlock();
        *slot = Arc::new(open_lock_file(live)?);
    }
    Err(io::Error::other("log lockfile changed repeatedly"))
}
