//! Owner-only on-disk inputs and the pairing process lock.
use std::fs;
use std::path::{Component, Path};

const MAX_INVITE_FILE_BYTES: u64 = 260;
#[cfg(unix)]
const OWNER_READ_WRITE_MODE: u32 = 0o600;
#[cfg(unix)]
const GROUP_OR_OTHER_MODE: u32 = 0o077;

pub(super) fn invite_path(
    profile: &Path,
    filename: Option<&str>,
) -> Result<std::path::PathBuf, String> {
    filename
        .and_then(|name| {
            let mut parts = Path::new(name).components();
            matches!(
                (parts.next(), parts.next()),
                (Some(Component::Normal(_)), None)
            )
            .then(|| profile.join(name))
        })
        .ok_or_else(|| "This workstation needs an owner pairing invite in its profile.".into())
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

pub(super) fn read_invite(path: &Path) -> Result<String, String> {
    let check = || "The owner pairing invite must be a private file in this profile.".to_owned();
    let info = fs::symlink_metadata(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            format!(
                "No sign-in invite was found at {}. On a paired computer, open Settings → Headscale and create a sign-in invite for a device on an existing private network, or a device invite for embedded Headscale.",
                path.display()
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
    if !invite.trim().starts_with("spair1.") {
        return Err("The owner pairing invite is invalid.".into());
    }
    Ok(invite)
}
