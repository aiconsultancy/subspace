//! Resolve the host-installed nsh independently of any draft.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use subspace_framework::core::path::find_tool;

use super::{Outcome, process};

const RESOLVE_LIMIT: Duration = Duration::from_secs(5);

/// The nsh to run, found once: `NSH`, `nsh` at an absolute path from
/// `find_tool`, or the one mise installed (`mise which nsh`, run from `/`, never from a
/// draft). It is the canonical path of the real binary, never a shim, so a
/// draft's folder cannot choose which nsh or which mise configuration runs.
pub(crate) fn find_nsh() -> Result<PathBuf, String> {
    static FOUND: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    if let Some(found) = FOUND.get() {
        return Ok(found.clone());
    }
    let found = locate_nsh()?;
    Ok(FOUND.get_or_init(|| found).clone())
}

fn locate_nsh() -> Result<PathBuf, String> {
    let named = std::env::var_os("NSH").map(PathBuf::from);
    let on_path = find_tool("nsh").ok();
    named
        .into_iter()
        .chain(on_path)
        .filter(|candidate| candidate.is_absolute())
        .filter_map(|candidate| fs::canonicalize(candidate).ok())
        .find(|candidate| candidate.is_file() && !is_shim(candidate))
        .or_else(mise_nsh)
        .ok_or_else(|| {
            "nsh is not installed. Install it with `mise use -g github:longbridge/nsh@0.7.1`, or set NSH to its absolute path, then restart the app.".to_owned()
        })
}

/// Whether `binary` is mise itself, which a shim resolves to.
fn is_shim(binary: &Path) -> bool {
    binary.file_name().is_some_and(|name| name == "mise")
}

/// The nsh mise installed, asked from `/` so only the global configuration
/// counts.
fn mise_nsh() -> Option<PathBuf> {
    let output = mise_which_nsh(mise_binary()?, RESOLVE_LIMIT)?;
    installed_nsh(output)
}

/// mise itself: on `PATH`, or where its installer or Homebrew puts it.
fn mise_binary() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    find_tool("mise")
        .ok()
        .filter(|candidate| candidate.is_absolute())
        .into_iter()
        .chain(home.map(|home| home.join(".local/bin/mise")))
        .chain([PathBuf::from("/opt/homebrew/bin/mise")])
        .find(|candidate| candidate.is_file())
}

/// `mise which nsh`, asked from `/`.
pub(super) fn mise_which_nsh(mise: PathBuf, limit: Duration) -> Option<Outcome> {
    let mut command = Command::new(mise);
    command
        .args(["which", "nsh"])
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    process::configure(&mut command);
    let child = command.spawn().ok()?;
    Some(process::wait_with_limit(child, limit))
}

/// The canonical nsh that `mise which nsh` printed, if it succeeded and
/// names a real binary rather than a shim.
pub(super) fn installed_nsh(output: Outcome) -> Option<PathBuf> {
    if !output.passed {
        return None;
    }
    let path = PathBuf::from(output.output.trim());
    if !path.is_absolute() {
        return None;
    }
    let path = fs::canonicalize(path).ok()?;
    // A shim resolves to mise itself.
    let shim = path.file_name().is_some_and(|name| name == "mise");
    (path.is_file() && !shim).then_some(path)
}
