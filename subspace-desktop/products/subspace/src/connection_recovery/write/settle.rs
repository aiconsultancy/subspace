//! Settles a journalled save: undoes an unfinished one, restoring every
//! original, or finishes a committed one by dropping the backups it no
//! longer needs. Either way the journal goes last.
use std::fs;
use std::io;
use std::path::Path;

use super::journal::{Entry, Journal, journal_path, read_journal, sha256};
use super::{has_required_permissions, staged_name, sync_folder};

/// Undoes or finishes the save a journal records, then removes it.
/// An unrecognised journal never triggers file changes.
pub(in crate::connection_recovery) fn recover(profile: &Path) -> Result<(), String> {
    let journal = read_journal(profile).map_err(|()| unrecoverable())?;
    let Some(journal) = journal else {
        return Ok(());
    };
    match journal.committed {
        true => verify_saved_files(profile, &journal).and_then(|()| finish(profile, &journal)),
        false => undo(profile, &journal),
    }
    .map_err(|()| unrecoverable())
}

fn verify_saved_files(profile: &Path, journal: &Journal) -> Result<(), ()> {
    for entry in &journal.files {
        let path = profile.join(&entry.name);
        if !is_new_file(&path, entry).map_err(drop)? {
            return Err(());
        }
    }
    Ok(())
}

fn unrecoverable() -> String {
    "Subspace could not recover an interrupted connection setup. It stopped before using this profile. Contact your administrator.".into()
}

/// Restores every original and removes only files whose contents are the
/// save's own, then the journal.
pub(super) fn undo(profile: &Path, journal: &Journal) -> Result<(), ()> {
    let mut failed = false;
    for entry in journal.files.iter().rev() {
        let path = profile.join(&entry.name);
        failed |= remove_if_present(&profile.join(staged_name(&entry.name))).is_err();
        let step = match &entry.backup {
            Some(backup) => restore(&profile.join(backup), &path, entry),
            None => remove_if_ours(&path, entry),
        };
        failed |= step.is_err();
    }
    sync_folder(profile);
    if failed {
        return Err(());
    }
    remove_journal(profile)
}

/// Drops the backups a committed save no longer needs, then the journal.
pub(super) fn finish(profile: &Path, journal: &Journal) -> Result<(), ()> {
    let mut failed = false;
    for entry in &journal.files {
        failed |= remove_if_present(&profile.join(staged_name(&entry.name))).is_err();
        if let (Some(backup), false) = (&entry.backup, entry.keep) {
            failed |= remove_if_present(&profile.join(backup)).is_err();
        }
    }
    sync_folder(profile);
    if failed {
        return Err(());
    }
    remove_journal(profile)
}

fn restore(backup: &Path, path: &Path, entry: &Entry) -> io::Result<()> {
    match fs::symlink_metadata(backup) {
        Ok(info) if info.is_file() => restore_original(backup, path, entry),
        Ok(_) => Err(io::Error::other("not an ordinary file")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            // The original might already have been restored. If the file
            // still satisfies the new file's requirements, the backup is lost.
            if is_new_file(path, entry)? {
                return Err(io::Error::other("connection setup backup is missing"));
            }
            Ok(())
        }
        Err(error) => Err(error),
    }
}

fn restore_original(backup: &Path, path: &Path, entry: &Entry) -> io::Result<()> {
    let (info, current) = match read_regular(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return fs::rename(backup, path),
        Err(error) => return Err(error),
    };
    if matches_new_file(&info, &current, entry) {
        return fs::rename(backup, path);
    }
    let (_, original) = read_regular(backup)?;
    if current == original {
        return fs::remove_file(backup);
    }
    Err(io::Error::other("connection setup destination changed"))
}

/// A permission repair can install identical bytes in a different inode.
fn is_new_file(path: &Path, entry: &Entry) -> io::Result<bool> {
    let (info, contents) = read_regular(path)?;
    Ok(matches_new_file(&info, &contents, entry))
}

fn matches_new_file(info: &fs::Metadata, contents: &[u8], entry: &Entry) -> bool {
    has_required_permissions(&entry.name, info) && sha256(contents) == entry.sha256
}

fn read_regular(path: &Path) -> io::Result<(fs::Metadata, Vec<u8>)> {
    let info = fs::symlink_metadata(path)?;
    if !info.is_file() {
        return Err(io::Error::other("not an ordinary file"));
    }
    fs::read(path).map(|bytes| (info, bytes))
}

/// Removes `path` only if it satisfies the save's contents and permissions.
fn remove_if_ours(path: &Path, entry: &Entry) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_file() => match is_new_file(path, entry) {
            Ok(true) => fs::remove_file(path),
            Ok(false) => Ok(()),
            Err(error) => Err(error),
        },
        Ok(_) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

fn remove_journal(profile: &Path) -> Result<(), ()> {
    remove_if_present(&journal_path(profile)).map_err(drop)?;
    sync_folder(profile);
    Ok(())
}
