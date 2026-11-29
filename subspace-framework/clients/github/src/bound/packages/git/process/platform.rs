#[cfg(unix)]
use std::process::{Child, Command};

#[cfg(unix)]
use subspace_core::http::Error;

#[cfg(unix)]
pub(super) struct Tree(i32);

#[cfg(unix)]
impl Tree {
    pub(super) fn attach(child: &Child) -> Result<Self, Error> {
        i32::try_from(child.id())
            .map(Self)
            .map_err(|_| super::failed())
    }
}

#[cfg(unix)]
impl Drop for Tree {
    fn drop(&mut self) {
        // SAFETY: the positive PID names the isolated group created for this
        // child by process_group(0). No caller-controlled PID is accepted.
        unsafe {
            libc::kill(-self.0, libc::SIGKILL);
        }
    }
}

#[cfg(unix)]
pub(super) fn configure(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
}

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(super) use windows::{Tree, configure};
