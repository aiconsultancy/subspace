//! Owner-only on-disk inputs and the pairing process lock.
use std::fs;
use std::io::Read as _;
use std::path::{Component, Path};

use crate::launch::{PairingError, PairingProblem};

const MAX_INVITE_FILE_BYTES: u64 = 260;
const PAIRING_CODE_LENGTH: usize = 64;
const MAX_IDENTITY_STORE_BYTES: u64 = 1024 * 1024;
#[cfg(unix)]
const OWNER_READ_WRITE_MODE: u32 = 0o600;
#[cfg(unix)]
const GROUP_OR_OTHER_MODE: u32 = 0o077;

pub(super) fn invite_path(
    profile: &Path,
    filename: Option<&str>,
) -> Result<std::path::PathBuf, PairingError> {
    filename
        .and_then(|name| {
            let mut parts = Path::new(name).components();
            matches!(
                (parts.next(), parts.next()),
                (Some(Component::Normal(_)), None)
            )
            .then(|| profile.join(name))
        })
        .ok_or_else(|| {
            PairingError::new(
                PairingProblem::MissingInvite,
                "This workstation needs an owner pairing invite in its profile.",
            )
        })
}

pub(super) fn lock_profile(profile: &Path) -> Result<fs::File, String> {
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(OWNER_READ_WRITE_MODE);
    }
    let unavailable = || "Could not lock the device pairing profile.".to_owned();
    let lock = options
        .open(profile.join("paired-device.lock"))
        .map_err(|_| unavailable())?;
    lock.lock().map_err(|_| unavailable())?;
    Ok(lock)
}

/// Whether `text` is exactly one sign-in invite code, `spair1.` and its
/// 64-character secret, and nothing else such as a device invite bundle.
pub(crate) fn is_sign_in_invite(text: &str) -> bool {
    text.strip_prefix("spair1.").is_some_and(|secret| {
        secret.len() == PAIRING_CODE_LENGTH
            && secret
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    })
}

pub(super) fn read_invite(path: &Path) -> Result<String, PairingError> {
    let check = || {
        PairingError::new(
            PairingProblem::InvalidInvite,
            "The owner pairing invite must be a private file in this profile.",
        )
    };
    let info = fs::symlink_metadata(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            PairingError::new(
                PairingProblem::MissingInvite,
                format!(
                    "No sign-in invite was found at {}. On a paired computer, open Settings → Headscale and create a sign-in invite for a device on an existing private network, or a device invite for embedded Headscale.",
                    path.display()
                ),
            )
        } else {
            check()
        }
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        if info.permissions().mode() & GROUP_OR_OTHER_MODE != 0 {
            return Err(check());
        }
    }
    if !info.is_file() || info.len() > MAX_INVITE_FILE_BYTES {
        return Err(check());
    }
    let invite = fs::read_to_string(path).map_err(|_| check())?;
    if !is_sign_in_invite(invite.trim()) {
        return Err(PairingError::new(
            PairingProblem::InvalidInvite,
            "The owner pairing invite is invalid.",
        ));
    }
    Ok(invite.trim().to_owned())
}

/// Refuses a saved identity store the vault would read as empty and then
/// overwrite: one that exists but is not a readable, owner-only JSON object
/// of text entries. A missing store is fine.
pub(crate) fn check_identity_store(path: &Path) -> Result<(), PairingError> {
    let unreadable = || {
        PairingError::new(
            PairingProblem::UnreadableIdentity,
            format!(
                "The saved device identity at {} cannot be read. Subspace has left it unchanged.",
                path.display()
            ),
        )
    };
    let info = match fs::symlink_metadata(path) {
        Ok(info) => info,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(unreadable()),
    };
    if !info.is_file() || info.len() > MAX_IDENTITY_STORE_BYTES {
        return Err(unreadable());
    }
    let mut data = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(MAX_IDENTITY_STORE_BYTES).read_to_end(&mut data))
        .map_err(|_| unreadable())?;
    serde_json::from_slice::<std::collections::BTreeMap<String, String>>(&data)
        .map(drop)
        .map_err(|_| unreadable())
}
