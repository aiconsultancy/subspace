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
