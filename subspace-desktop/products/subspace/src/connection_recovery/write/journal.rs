//! The durable record of a save in progress: which files it touches, their
//! backups and the new contents' digests. Only the save's own files and
//! their backups can be named, so a damaged journal cannot reach elsewhere.
use std::collections::BTreeSet;
use std::fs;
use std::io::{self, Read as _, Write as _};
use std::path::{Component, Path, PathBuf};

use ring::digest::{SHA256, digest};
use serde::{Deserialize, Serialize};

use super::sync_folder;

const SHA256_HEX_LENGTH: usize = 64;
/// The journal of a save in progress, in the profile.
pub(in crate::connection_recovery) const JOURNAL: &str = "connection-setup.json";
/// The only files a save may write, so a journal cannot name another.
const NAMES: [&str; 4] = [
    "device-invite",
    "embedded-network.key",
    "embedded-network.json",
    "connection.json",
];
pub(super) const JOURNAL_VERSION: u32 = 1;
const MAX_JOURNAL_BYTES: u64 = 16 * 1024;
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Journal {
    pub(super) version: u32,
    pub(super) committed: bool,
    pub(super) files: Vec<Entry>,
}

/// A file the save installs: over the original, kept as `backup`, or new.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Entry {
    pub(super) name: String,
    pub(super) backup: Option<String>,
    pub(super) keep: bool,
    pub(super) sha256: String,
}

pub(in crate::connection_recovery) fn journal_path(profile: &Path) -> PathBuf {
    profile.join(JOURNAL)
}

/// Whether a save left a journal: anything at its path counts.
pub(in crate::connection_recovery) fn pending(profile: &Path) -> bool {
    !matches!(
        fs::symlink_metadata(journal_path(profile)),
        Err(error) if error.kind() == io::ErrorKind::NotFound
    )
}

pub(super) fn read_journal(profile: &Path) -> Result<Option<Journal>, ()> {
    let path = journal_path(profile);
    match fs::symlink_metadata(&path) {
        Ok(info) if info.is_file() && info.len() <= MAX_JOURNAL_BYTES => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        _ => return Err(()),
    }
    let mut data = Vec::new();
    fs::File::open(&path)
        .and_then(|file| file.take(MAX_JOURNAL_BYTES).read_to_end(&mut data))
        .map_err(drop)?;
    let journal: Journal = serde_json::from_slice(&data).map_err(drop)?;
    valid(&journal).then_some(Some(journal)).ok_or(())
}

/// Whether a journal names only the save's own files and their backups.
fn valid(journal: &Journal) -> bool {
    let mut seen = BTreeSet::new();
    journal.version == JOURNAL_VERSION
        && journal.files.iter().all(|entry| {
            NAMES.contains(&entry.name.as_str())
                && seen.insert(entry.name.as_str())
                && entry.sha256.len() == SHA256_HEX_LENGTH
                && entry.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
                && entry.backup.as_deref().is_none_or(|backup| {
                    backup.starts_with(&format!("{}.backup-", entry.name)) && single_name(backup)
                })
        })
}

fn single_name(name: &str) -> bool {
    let mut parts = Path::new(name).components();
    matches!(
        (parts.next(), parts.next()),
        (Some(Component::Normal(_)), None)
    )
}

/// Writes the journal in place of any earlier one, durably.
pub(super) fn write_journal(profile: &Path, journal: &Journal) -> io::Result<()> {
    let text = serde_json::to_vec(journal).map_err(io::Error::other)?;
    let mut temp = tempfile::NamedTempFile::new_in(profile)?;
    temp.write_all(&text)?;
    temp.as_file().sync_all()?;
    temp.persist(journal_path(profile))
        .map_err(|error| error.error)?;
    sync_folder(profile);
    Ok(())
}

pub(super) fn sha256(data: &[u8]) -> String {
    digest(&SHA256, data)
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
