use std::os::windows::{io::AsRawHandle, process::CommandExt};
use std::process::{Child, Command};

use subspace_core::http::Error;
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE},
    System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    },
};

pub(in crate::bound::packages::git::process) struct Tree(HANDLE);

#[cfg(test)]
mod tests;
mod thread;

impl Tree {
    // qual:allow(unsafe) reason: "Narrow Windows job-object FFI wrapper checks both calls and keeps the job, child handle, and sized local limits structure alive."
    pub(in crate::bound::packages::git::process) fn attach(child: &Child) -> Result<Self, Error> {
        let tree = create_job()?;
        let limits = limits();
        // SAFETY: pointers and byte size describe `limits`; both handles remain
        // live through the calls, and no ownership of the child handle moves.
        let configured = unsafe {
            SetInformationJobObject(
                tree.0,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of_val(&limits) as u32,
            ) != 0
                && AssignProcessToJobObject(tree.0, child.as_raw_handle()) != 0
        };
        if !configured {
            return Err(super::super::failed());
        }
        // CREATE_SUSPENDED prevents Git from starting helpers before the job
        // owns it. Failed assignment or resume never starts the primary thread.
        thread::resume(child.id())?;
        Ok(tree)
    }
}

// qual:allow(unsafe) reason: "Windows job creation requires FFI; null is checked before the owned handle enters Tree's RAII cleanup."
fn create_job() -> Result<Tree, Error> {
    // SAFETY: null pointers request an unnamed job with default security.
    let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if handle.is_null() {
        return Err(super::super::failed());
    }
    Ok(Tree(handle))
}

fn limits() -> JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    // SAFETY: this Windows POD structure has a valid all-zero initial state.
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    limits
}

impl Drop for Tree {
    fn drop(&mut self) {
        // SAFETY: Tree uniquely owns this valid job handle. Closing the job
        // terminates its Git helpers as well as a still-running Git process.
        unsafe {
            CloseHandle(self.0);
        }
    }
}

pub(in crate::bound::packages::git::process) fn configure(command: &mut Command) {
    use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
    command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
}
