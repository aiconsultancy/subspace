//! Settles a journalled save: undoes an unfinished one, restoring every
//! original, or finishes a committed one by dropping the backups it no
//! longer needs. Either way the journal goes last.
use std::fs;
use std::io;
use std::path::Path;

use super::journal::{Journal, journal_path, read_journal, sha256};
use super::{staged_name, sync_folder};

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
        if sha256(&read_regular(&path).map_err(drop)?) != entry.sha256 {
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
            Some(backup) => restore(&profile.join(backup), &path, &entry.sha256),
            None => remove_if_ours(&path, &entry.sha256),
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

fn restore(backup: &Path, path: &Path, new_digest: &str) -> io::Result<()> {
    match fs::symlink_metadata(backup) {
        Ok(info) if info.is_file() => restore_original(backup, path, new_digest),
        Ok(_) => Err(io::Error::other("not an ordinary file")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            // The original might already have been restored. If the file
            // still contains the new bytes, the backup is genuinely lost.
            if sha256(&read_regular(path)?) == new_digest {
                return Err(io::Error::other("connection setup backup is missing"));
            }
            Ok(())
        }
        Err(error) => Err(error),
    }
}

fn restore_original(backup: &Path, path: &Path, new_digest: &str) -> io::Result<()> {
    let current = match read_regular(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return fs::rename(backup, path),
        Err(error) => return Err(error),
    };
    if sha256(&current) == new_digest {
        return fs::rename(backup, path);
    }
    if current == read_regular(backup)? {
        return fs::remove_file(backup);
    }
    Err(io::Error::other("connection setup destination changed"))
}

fn read_regular(path: &Path) -> io::Result<Vec<u8>> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(io::Error::other("not an ordinary file"));
    }
    fs::read(path)
}

/// Removes `path` only if it holds exactly the save's contents.
fn remove_if_ours(path: &Path, expected: &str) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_file() => match fs::read(path) {
            Ok(data) if sha256(&data) == expected => fs::remove_file(path),
            Ok(_) => Ok(()),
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
