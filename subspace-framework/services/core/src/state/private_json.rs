//! Owner-only JSON writes and their stable cross-process lock.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::Serialize;

#[cfg(unix)]
const OWNER_ONLY_DIR_MODE: u32 = 0o700;
#[cfg(unix)]
const OWNER_ONLY_FILE_MODE: u32 = 0o600;

/// Writes `value` as pretty JSON and syncs the replacement's directory on Unix.
/// If that sync fails, the replacement may already be visible.
pub(crate) fn write_private_json(file: &Path, value: &impl Serialize) -> io::Result<()> {
    create_private_parent(file)?;
    let text = serde_json::to_string_pretty(value).map_err(io::Error::other)?;
    super::write_atomic(file, &text)?;
    #[cfg(unix)]
    sync_parent(file)?;
    Ok(())
}

#[cfg(unix)]
fn sync_parent(file: &Path) -> io::Result<()> {
    let dir = file
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::File::open(dir)?.sync_all()
}

/// Keep the lock on a stable sibling: the JSON file itself is replaced.
/// The lock is released when the returned handle is dropped.
pub(crate) fn lock_private_json(file: &Path) -> io::Result<fs::File> {
    let mut path = file.as_os_str().to_owned();
    path.push(".lock");
    let path = PathBuf::from(path);
    create_private_parent(&path)?;
    reject_non_file(&path)?;
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(OWNER_ONLY_FILE_MODE);
    }
    let lock = options.open(&path)?;
    crate::private_file::set_owner_only(&path)?;
    lock.lock()?;
    Ok(lock)
}

fn reject_non_file(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Ok(()),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid JSON lock file.",
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn create_private_parent(file: &Path) -> io::Result<()> {
    if let Some(dir) = file.parent() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt as _;
            builder.mode(OWNER_ONLY_DIR_MODE);
        }
        builder.create(dir)?;
    }
    Ok(())
}
