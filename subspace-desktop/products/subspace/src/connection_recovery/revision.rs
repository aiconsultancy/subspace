//! A setup window may only replace the profile it inspected.
use std::{
    collections::BTreeMap,
    fs::{self, Metadata},
    io::{self, Read as _},
    path::Path,
};

use ring::digest::{Digest, SHA256, digest};

use super::write::File;
use crate::connection::FILE_NAME;
use crate::enrolment::{NETWORK_FILE, NETWORK_KEY, PAIRING_FILE};

const PROFILE_FILES: [&str; 4] = [FILE_NAME, NETWORK_FILE, NETWORK_KEY, PAIRING_FILE];
const MAX_PROFILE_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone)]
pub(super) struct Revision(BTreeMap<&'static str, FileVersion>);

impl Revision {
    pub(super) fn read(profile: &Path) -> Self {
        Self(
            PROFILE_FILES
                .into_iter()
                .map(|name| {
                    (
                        name,
                        file_version(&profile.join(name)).unwrap_or(FileVersion::Unreadable),
                    )
                })
                .collect(),
        )
    }

    pub(super) fn check(&self, current: &Self, files: &[File]) -> Result<(), String> {
        for file in files {
            let old = self.0.get(file.name);
            if matches!(old, None | Some(FileVersion::Unreadable)) {
                return Err(format!(
                    "Subspace could not check {} in this profile and left it unchanged.",
                    file.name
                ));
            }
            if old != current.0.get(file.name) {
                return Err(
                "The profile changed while setup was open. Subspace left it unchanged. Open Subspace again to use the latest settings.".into(),
                );
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum FileVersion {
    Missing,
    NotRegular,
    Unreadable,
    Regular { hash: Vec<u8>, mode: u32 },
}

fn file_version(path: &Path) -> io::Result<FileVersion> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => metadata,
        Ok(_) => return Ok(FileVersion::NotRegular),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(FileVersion::Missing),
        Err(error) => return Err(error),
    };
    let hash = fingerprint(path)?;
    Ok(FileVersion::Regular {
        hash: hash.as_ref().to_vec(),
        mode: mode(&metadata),
    })
}

fn fingerprint(path: &Path) -> io::Result<Digest> {
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(MAX_PROFILE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_PROFILE_BYTES {
        return Err(io::Error::other("The profile file is too large to check."));
    }
    Ok(digest(&SHA256, &bytes))
}

fn mode(metadata: &Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        metadata.permissions().mode()
    }
    #[cfg(not(unix))]
    {
        u32::from(metadata.permissions().readonly())
    }
}
