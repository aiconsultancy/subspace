//! The macOS sandbox nsh runs in, and the folders it may read.

use std::path::Path;
use std::process::Command;
#[cfg(any(target_os = "macos", all(test, unix)))]
use std::{fs, path::PathBuf};

use super::Prepared;

/// The folder nsh is installed in, which the sandbox lets it read: the
/// folder above its `bin` folder when that holds nsh's `runtime` folder, as
/// mise's install does, or else only the binary's own folder. A shared
/// `bin` such as `~/.cargo/bin` or `~/.local/bin` never opens its parent.
#[cfg(any(target_os = "macos", all(test, unix)))]
pub(super) fn install_dir(nsh: &Path) -> PathBuf {
    let bin = nsh.parent().unwrap_or(Path::new("/"));
    match (bin.file_name(), bin.parent()) {
        (Some(name), Some(parent))
            if name == "bin"
                && fs::symlink_metadata(parent.join("runtime")).is_ok_and(|meta| meta.is_dir()) =>
        {
            parent.to_path_buf()
        }
        _ => bin.to_path_buf(),
    }
}

/// macOS's sandbox runner.
pub(super) const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// nsh under `sandbox-exec`: reads the validated input snapshot, output,
/// nsh's install and the system; writes the draft's `.nsh/` folder;
/// runs only nsh's own and the
/// system's programs, never `launchctl`, `open` or `osascript`; no
/// network, no Mach services and no Apple events. Without `runner` nothing
/// runs.
#[cfg(target_os = "macos")]
pub(super) fn sandboxed(prepared: &Prepared, runner: &Path) -> Result<Command, String> {
    let runner = Some(runner)
        .filter(|runner| runner.is_file())
        .ok_or_else(no_sandbox)?;
    Ok(sandbox_command(prepared, runner))
}

/// `nsh` under `runner` with the sandbox profile for this draft.
#[cfg(target_os = "macos")]
fn sandbox_command(prepared: &Prepared, runner: &Path) -> Command {
    let quote = |path: &Path| {
        path.to_string_lossy()
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
    };
    let draft = quote(&prepared.dir);
    let output = quote(&prepared.output);
    let install = quote(&install_dir(&prepared.nsh));
    let profile = format!(
        r#"(version 1)
(allow default)
(deny network*)
(deny process-exec (require-not (require-any (subpath "{install}") (subpath "/bin") (subpath "/usr/bin"))))
(deny file-read-data (require-not (require-any (literal "/") (subpath "{draft}") (subpath "{output}") (subpath "{install}") (subpath "/bin") (subpath "/usr/bin") (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/Library/Apple") (subpath "/private/var/db") (subpath "/private/etc") (subpath "/dev"))))
(deny file-write* (require-not (require-any (subpath "{output}") (subpath "/dev"))))
(deny process-exec (literal "/bin/launchctl") (literal "/usr/bin/open") (literal "/usr/bin/osascript"))
(deny mach-lookup)
(deny appleevent-send)
"#
    );
    let mut command = Command::new(runner);
    command.arg("-p").arg(profile).arg(&prepared.nsh);
    command
}

/// Elsewhere there is no sandbox, so a draft does not run.
#[cfg(not(target_os = "macos"))]
pub(super) fn sandboxed(_prepared: &Prepared, _runner: &Path) -> Result<Command, String> {
    Err(no_sandbox())
}

pub(super) fn no_sandbox() -> String {
    "Drafts run only where nsh can run in a sandbox, which is macOS with /usr/bin/sandbox-exec. This system has none, so the draft did not run.".into()
}
