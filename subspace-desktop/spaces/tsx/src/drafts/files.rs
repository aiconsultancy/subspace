//! A draft's files. Every path is checked twice: its text by
//! [`RelPath`], and on disk, where each existing component under the draft
//! folder must be a plain folder or file, never a symlink. Folders are
//! created owner-only.

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use super::names::RelPath;

mod listing;

pub(crate) use listing::list;

/// The largest file a draft may hold.
pub(crate) const FILE_MAX: usize = 256 * 1024;
/// The most files a draft may hold.
pub(crate) const FILES_MAX: usize = 200;
/// Owner-only folders.
const FOLDER_MODE: u32 = 0o700;
/// Owner-only files.
const FILE_MODE: u32 = 0o600;
macro_rules! symlink_folder_error {
    ($folder:expr) => {
        format!(
            "{} is a symlink. Drafts never follow symlinks; remove it.",
            $folder.display()
        )
    };
}

macro_rules! folder_io_error {
    ($folder:expr, $error:expr) => {
        format!("{}: {}", $folder.display(), $error)
    };
}

/// One file of a draft and its size.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Entry {
    pub(crate) path: RelPath,
    pub(crate) bytes: u64,
}

/// Creates `folder` owner-only if missing, and refuses it if it is a
/// symlink or not a folder.
pub(crate) fn owner_folder(folder: &Path) -> Result<(), String> {
    ensure_owner_folder(folder)
}

fn ensure_owner_folder(folder: &Path) -> Result<(), String> {
    match fs::symlink_metadata(folder) {
        Ok(meta) if meta.file_type().is_symlink() => Err(symlink_folder_error!(folder)),
        Ok(meta) if !meta.is_dir() => Err(format!("{} is not a folder.", folder.display())),
        Ok(_) => set_folder_mode(folder),
        Err(_) => match create_private_folder(folder) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                match fs::symlink_metadata(folder) {
                    Ok(meta) if meta.file_type().is_symlink() => Err(symlink_folder_error!(folder)),
                    Ok(meta) if !meta.is_dir() => {
                        Err(format!("{} is not a folder.", folder.display()))
                    }
                    Ok(_) => set_folder_mode(folder),
                    Err(error) => Err(folder_io_error!(folder, error)),
                }
            }
            Err(error) => Err(folder_io_error!(folder, error)),
        },
    }
}

/// Creates `folder` owner-only only when this call reserves the name.
pub(crate) fn create_owner_folder(folder: &Path) -> Result<(), String> {
    create_private_folder(folder).map_err(|error| directory_error(folder, error))
}

#[cfg(unix)]
fn create_private_folder(folder: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt as _;
    fs::DirBuilder::new().mode(FOLDER_MODE).create(folder)
}

#[cfg(not(unix))]
fn create_private_folder(_folder: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "owner-only draft storage is unavailable on this platform",
    ))
}

#[cfg(unix)]
fn set_folder_mode(folder: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt as _;
    fs::set_permissions(folder, fs::Permissions::from_mode(FOLDER_MODE))
        .map_err(|error| error.to_string())
}

#[cfg(not(unix))]
fn set_folder_mode(_folder: &Path) -> Result<(), String> {
    Err("Owner-only draft storage is unavailable on this platform.".into())
}

fn directory_error(folder: &Path, error: std::io::Error) -> String {
    format!("{}: {error}", folder.display())
}

/// The file `path` under `draft`, if no component on the way is a symlink.
/// A missing tail is allowed: it is created later.
pub(crate) fn resolve(draft: &Path, path: &RelPath) -> Result<PathBuf, String> {
    let mut at = draft.to_path_buf();
    check_plain(&at)?;
    for part in path.components() {
        refuse_case_twin(&at, part)?;
        at.push(part);
        if !check_plain(&at)? {
            break;
        }
    }
    Ok(path.under(draft))
}

/// Refuses `part` if `folder` holds an entry of the same name in another
/// case: on macOS's default file system they are one file, so a write to
/// `NSH.JSON` would reach `nsh.json`.
fn refuse_case_twin(folder: &Path, part: &str) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(folder) else {
        return Ok(());
    };
    let twin = entries.flatten().find_map(|entry| {
        let name = entry.file_name().to_string_lossy().into_owned();
        (name != part && name.eq_ignore_ascii_case(part)).then_some(name)
    });
    match twin {
        Some(name) => Err(format!(
            "{part} differs from the existing {name} only in case; use {name}."
        )),
        None => Ok(()),
    }
}

/// Whether `path` exists; an error if it is a symlink.
fn check_plain(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(symlink(path)),
        Ok(meta) if !meta.is_dir() && !regular_file(&meta) => {
            Err(format!("{} is not a plain file or folder.", path.display()))
        }
        Ok(meta) if meta.is_file() => {
            if multiply_linked(&meta) {
                Err(format!(
                    "{} has multiple links; drafts refuse linked files.",
                    path.display()
                ))
            } else {
                Ok(true)
            }
        }
        Ok(_) => Ok(true),
        Err(_) => Ok(false),
    }
}

fn symlink(path: &Path) -> String {
    format!(
        "{} is a symlink. Drafts never follow symlinks; remove it.",
        path.display()
    )
}

fn not_file(path: &RelPath) -> String {
    format!("{path} is not a file.")
}

fn linked_file(path: &RelPath) -> String {
    format!("{path} has multiple links; drafts refuse linked files.")
}

fn missing_file(path: &RelPath) -> String {
    format!("{path} does not exist.")
}

/// The text of `path` in `draft`.
pub(crate) fn read(draft: &Path, path: &RelPath) -> Result<String, String> {
    let file = resolve(draft, path)?;
    let meta = fs::symlink_metadata(&file).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            missing_file(path)
        } else {
            format!("{path} cannot be inspected: {error}")
        }
    })?;
    if !regular_file(&meta) {
        return Err(not_file(path));
    }
    if multiply_linked(&meta) {
        return Err(linked_file(path));
    }
    if meta.len() > FILE_MAX as u64 {
        return Err(format!("{path} is larger than {} KiB.", FILE_MAX / 1024));
    }
    fs::read_to_string(&file).map_err(|error| {
        if error.kind() == std::io::ErrorKind::InvalidData {
            format!("{path} is not UTF-8 text.")
        } else {
            format!("{path} could not be read: {error}")
        }
    })
}

pub(crate) fn is_missing_error(path: &RelPath, error: &str) -> bool {
    error == missing_file(path)
}

/// Writes `text` to `path` in `draft`, creating owner-only folders on the
/// way. The file is written beside its target and renamed over it, never
/// through a symlink.
pub(crate) fn write(draft: &Path, path: &RelPath, text: &str) -> Result<(), String> {
    if text.len() > FILE_MAX {
        return Err(format!(
            "{path} would be larger than {} KiB.",
            FILE_MAX / 1024
        ));
    }
    let file = resolve(draft, path)?;
    match fs::symlink_metadata(&file) {
        Ok(meta) if !regular_file(&meta) => return Err(not_file(path)),
        Ok(meta) if multiply_linked(&meta) => return Err(linked_file(path)),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if list(draft)?.len() >= FILES_MAX {
                return Err(format!("A draft holds at most {FILES_MAX} files."));
            }
        }
        Err(error) => return Err(format!("{path} cannot be inspected: {error}")),
    }
    create_parents(draft, path)?;
    let staged = file.with_file_name(format!(
        ".{}.staged",
        path.components().last().map_or("file", String::as_str)
    ));
    let _ = fs::remove_file(&staged);
    let written = create_private_file(&staged)
        .and_then(|mut out| out.write_all(text.as_bytes()))
        .and_then(|()| fs::rename(&staged, &file));
    written.map_err(|error| {
        let _ = fs::remove_file(&staged);
        format!("{path} was not saved: {error}")
    })
}

#[cfg(unix)]
fn create_private_file(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt as _;
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(FILE_MODE)
        .open(path)
}

#[cfg(not(unix))]
fn create_private_file(_path: &Path) -> std::io::Result<fs::File> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "owner-only draft storage is unavailable on this platform",
    ))
}

fn regular_file(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_file()
}

#[cfg(unix)]
fn multiply_linked(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    metadata.nlink() != 1
}

#[cfg(not(unix))]
fn multiply_linked(_metadata: &fs::Metadata) -> bool {
    false
}

/// Creates the folders above `path`, each owner-only and checked.
fn create_parents(draft: &Path, path: &RelPath) -> Result<(), String> {
    let parts = path.components();
    let mut at = draft.to_path_buf();
    for part in &parts[..parts.len().saturating_sub(1)] {
        at.push(part);
        owner_folder(&at)?;
    }
    Ok(())
}

/// Deletes the file `path` from `draft`.
pub(crate) fn delete(draft: &Path, path: &RelPath) -> Result<(), String> {
    let file = resolve(draft, path)?;
    match fs::symlink_metadata(&file) {
        Ok(meta) if regular_file(&meta) && !multiply_linked(&meta) => {
            fs::remove_file(&file).map_err(|error| error.to_string())
        }
        Ok(meta) if regular_file(&meta) => Err(linked_file(path)),
        Ok(_) => Err(not_file(path)),
        Err(_) => Err(missing_file(path)),
    }
}
