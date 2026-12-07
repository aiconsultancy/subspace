//! Replaces a set of profile files as one transaction. A durable journal
//! names every file it touches before any changes; each original is kept by
//! a hard-linked backup until the journal records the commit. Startup
//! ([`recover`]) undoes a save the journal shows unfinished and finishes the
//! clean-up of a committed one, so the app never starts on a mixture of old
//! and new files.
mod journal;
mod settle;

use std::fs;
use std::io::{self, Write as _};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(test)]
pub(super) use self::journal::JOURNAL;
pub(super) use self::journal::pending;
use self::journal::{Entry, JOURNAL_VERSION, Journal, sha256, write_journal};
pub(super) use self::settle::recover;
use self::settle::{finish, undo};

const MAX_BACKUP_ATTEMPTS: u32 = 100;
#[cfg(unix)]
const OWNER_READ_WRITE_MODE: u32 = 0o600;
#[cfg(unix)]
const GROUP_OTHER_ACCESS_MODE: u32 = 0o077;

/// One file to install in the profile.
pub(super) struct File {
    pub(super) name: &'static str,
    contents: String,
    /// Whether a replaced original stays as a backup after success. Only
    /// unreadable connection settings the person agreed to replace do.
    keep_backup: bool,
}

impl File {
    pub(super) fn new(name: &'static str, contents: String, keep_backup: bool) -> Self {
        Self {
            name,
            contents,
            keep_backup,
        }
    }
}

/// Where a save stages a file's new contents before installing it.
fn staged_name(name: &str) -> String {
    format!(".{name}.setup-new")
}

pub(super) fn replace(profile: &Path, files: &[File]) -> Result<(), String> {
    replace_with(profile, files, &mut |_| Ok(()))
}

/// [`replace`], calling `before` ahead of installing each file, so tests can
/// interrupt it. The caller holds the profile lock.
pub(super) fn replace_with(
    profile: &Path,
    files: &[File],
    before: &mut dyn FnMut(&Path) -> io::Result<()>,
) -> Result<(), String> {
    recover(profile)?;
    let planned = plan(profile, files)?;
    if planned.is_empty() {
        return Ok(());
    }
    let mut journal = Journal {
        version: JOURNAL_VERSION,
        committed: false,
        files: planned.iter().map(|(entry, _)| entry.clone()).collect(),
    };
    write_journal(profile, &journal)
        .map_err(|_| "Could not start saving the profile, so nothing changed.".to_owned())?;
    if let Err(name) = apply(profile, &planned, before) {
        return match undo(profile, &journal) {
            Ok(()) => Err(format!(
                "Could not save {name} in the profile, so Subspace restored the earlier files."
            )),
            Err(()) => Err(format!(
                "Could not save {name} in the profile. Subspace will restore the earlier files when it next opens."
            )),
        };
    }
    journal.committed = true;
    write_journal(profile, &journal).map_err(|_| {
        // The journal on disk still says pending, so undoing is consistent.
        let _ = undo(profile, &journal);
        "Could not finish saving the profile, so Subspace restored the earlier files.".to_owned()
    })?;
    // Committed: anything left over is tidied on the next start.
    let _ = finish(profile, &journal);
    Ok(())
}

/// Checks every destination and decides how each changed file goes in,
/// before anything in the profile changes.
fn plan<'a>(profile: &Path, files: &'a [File]) -> Result<Vec<(Entry, &'a File)>, String> {
    let mut planned = Vec::new();
    for file in files {
        let path = profile.join(file.name);
        let text = format!("{}\n", file.contents);
        let refused = |why: &str| {
            format!(
                "{} in the profile {why}, so Subspace left the profile unchanged.",
                file.name
            )
        };
        let backup = match fs::symlink_metadata(&path) {
            Ok(info) if info.is_file() => {
                if has_required_permissions(file.name, &info)
                    && fs::read(&path).is_ok_and(|saved| saved == text.as_bytes())
                {
                    continue;
                }
                if info.permissions().readonly() {
                    return Err(refused("is read-only"));
                }
                Some(backup_name(&path).ok_or_else(|| refused("cannot be backed up"))?)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            _ => return Err(refused("is not an ordinary file")),
        };
        let staged = profile.join(staged_name(file.name));
        if fs::symlink_metadata(&staged).is_ok() {
            fs::remove_file(&staged).map_err(|_| refused("cannot be prepared"))?;
        }
        let entry = Entry {
            name: file.name.to_owned(),
            backup,
            keep: file.keep_backup,
            sha256: sha256(text.as_bytes()),
        };
        planned.push((entry, file));
    }
    Ok(planned)
}

/// Stages each file privately, then installs them in order. Returns the
/// name of the file that failed.
fn apply(
    profile: &Path,
    planned: &[(Entry, &File)],
    before: &mut dyn FnMut(&Path) -> io::Result<()>,
) -> Result<(), &'static str> {
    for (_, file) in planned {
        let text = format!("{}\n", file.contents);
        write_private(&profile.join(staged_name(file.name)), text.as_bytes())
            .map_err(|_| file.name)?;
    }
    sync_folder(profile);
    for (entry, file) in planned {
        let path = profile.join(file.name);
        let staged = profile.join(staged_name(file.name));
        before(&path)
            .and_then(|()| install(profile, &path, &staged, entry.backup.as_deref()))
            .map_err(|_| file.name)?;
    }
    sync_folder(profile);
    Ok(())
}

/// Puts `staged` at `path`: beside nothing when nothing was there, or over
/// the original after linking it to its backup, so it is never missing. A
/// file that appeared or vanished since planning is a conflict.
fn install(profile: &Path, path: &Path, staged: &Path, backup: Option<&str>) -> io::Result<()> {
    match backup {
        None => {
            fs::hard_link(staged, path)?;
            fs::remove_file(staged)
        }
        Some(backup) => {
            if !fs::symlink_metadata(path)?.is_file() {
                return Err(io::Error::other("not an ordinary file"));
            }
            fs::hard_link(path, profile.join(backup))?;
            sync_folder(profile);
            fs::rename(staged, path)
        }
    }
}

/// A free `<name>.backup-<seconds>[-n]` beside `path`.
fn backup_name(path: &Path) -> Option<String> {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs());
    let name = path.file_name()?.to_str()?;
    (0..MAX_BACKUP_ATTEMPTS)
        .map(|attempt| match attempt {
            0 => format!("{name}.backup-{seconds}"),
            n => format!("{name}.backup-{seconds}-{n}"),
        })
        .find(|candidate| fs::symlink_metadata(path.with_file_name(candidate)).is_err())
}

/// Creates `path`, readable by the owner only, with `data`, synced.
fn write_private(path: &Path, data: &[u8]) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(OWNER_READ_WRITE_MODE);
    }
    let mut file = options.open(path)?;
    file.write_all(data)?;
    file.sync_all()
}

/// Credential bytes are usable only when no group or other access is granted.
fn has_required_permissions(name: &str, info: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        match name {
            "device-invite" | "embedded-network.key" => {
                info.permissions().mode() & GROUP_OTHER_ACCESS_MODE == 0
            }
            // Connection and network settings have no credential mode requirement.
            _ => true,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (name, info);
        true
    }
}

pub(super) fn sync_folder(profile: &Path) {
    #[cfg(unix)]
    if let Ok(folder) = fs::File::open(profile) {
        let _ = folder.sync_all();
    }
    #[cfg(not(unix))]
    let _ = profile;
}
