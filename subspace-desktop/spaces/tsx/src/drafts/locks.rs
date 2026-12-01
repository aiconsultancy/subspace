//! Stable locks for draft names and the shared draft-install index.

use std::fs::File;
use std::path::Path;

use super::Name;

const LOCKS_DIR: &str = ".locks";
const INSTALLS_LOCK: &str = ".installs.lock";
pub(crate) struct DraftLock(File);

impl Drop for DraftLock {
    fn drop(&mut self) {
        // A concurrent fork can briefly hold another descriptor for this file.
        let _ = self.0.unlock();
    }
}

pub(super) fn name(root: &Path, name: &Name) -> Result<DraftLock, String> {
    let folder = root.join(LOCKS_DIR);
    super::files::owner_folder(&folder)?;
    acquire(folder.join(format!("{name}.lock")))
}

pub(super) fn try_name(root: &Path, name: &Name) -> Result<Option<DraftLock>, String> {
    let folder = root.join(LOCKS_DIR);
    super::files::owner_folder(&folder)?;
    try_acquire(folder.join(format!("{name}.lock")))
}

pub(super) fn installs(root: &Path) -> Result<DraftLock, String> {
    acquire(root.join(INSTALLS_LOCK))
}

fn acquire(path: impl AsRef<Path>) -> Result<DraftLock, String> {
    let file = open(path)?;
    file.lock()
        .map_err(|error| format!("Could not lock draft state: {error}"))?;
    Ok(DraftLock(file))
}

fn try_acquire(path: impl AsRef<Path>) -> Result<Option<DraftLock>, String> {
    let file = open(path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(DraftLock(file))),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(error)) => {
            Err(format!("Could not lock draft state: {error}"))
        }
    }
}

fn open(path: impl AsRef<Path>) -> Result<File, String> {
    open_private(path.as_ref())
}

#[cfg(unix)]
fn open_private(path: &Path) -> Result<File, String> {
    use std::fs::OpenOptions;
    use std::os::unix::fs::{MetadataExt as _, OpenOptionsExt as _};

    const LOCK_MODE: u32 = 0o600;
    let before = match std::fs::symlink_metadata(path) {
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(inspect_error(error)),
    };
    if before
        .as_ref()
        .is_some_and(|metadata| !metadata.file_type().is_file() || metadata.nlink() != 1)
    {
        return Err("Draft lock must be a regular, singly linked file.".into());
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(LOCK_MODE)
        .open(path)
        .map_err(|error| format!("Could not open draft lock: {error}"))?;
    let opened = file.metadata().map_err(inspect_error)?;
    let current = std::fs::symlink_metadata(path).map_err(inspect_error)?;
    if !current.file_type().is_file()
        || current.nlink() != 1
        || current.dev() != opened.dev()
        || current.ino() != opened.ino()
        || before.is_some_and(|metadata| {
            metadata.dev() != current.dev() || metadata.ino() != current.ino()
        })
    {
        return Err("Draft lock changed while opening.".into());
    }
    Ok(file)
}

#[cfg(unix)]
fn inspect_error(error: std::io::Error) -> String {
    format!("Could not inspect draft lock: {error}")
}

#[cfg(not(unix))]
fn open_private(_path: &Path) -> Result<File, String> {
    Err("Owner-only draft locks are unavailable on this platform.".into())
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    #[test]
    fn dropping_the_guard_releases_the_lock_with_an_inherited_descriptor_open() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("draft.lock");
        let held = super::acquire(&path).unwrap();
        let inherited = held.0.try_clone().unwrap();

        assert!(super::try_acquire(&path).unwrap().is_none());
        drop(held);
        assert!(super::try_acquire(&path).unwrap().is_some());
        drop(inherited);
    }
}
