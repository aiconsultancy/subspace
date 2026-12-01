use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

use subspace_core::http::Error;
use windows_sys::Win32::{
    Foundation::{ERROR_NO_MORE_FILES, GetLastError, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
        },
        Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME},
    },
};

const MAX_SNAPSHOT_THREADS: usize = 1_000_000;

// qual:allow(unsafe) reason: "Narrow Windows snapshot/OpenThread wrapper checks both handles before transferring their unique ownership to OwnedHandle."
pub(super) fn primary(process: u32) -> Result<OwnedHandle, Error> {
    // SAFETY: this read-only snapshot has no caller-owned pointers.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(super::super::super::failed());
    }
    // SAFETY: CreateToolhelp32Snapshot returned this valid, unique handle.
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let id = only_thread(&snapshot, process)?;
    // SAFETY: the ID came from the snapshot for this still-suspended child.
    let handle = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, id) };
    if handle.is_null() {
        return Err(super::super::super::failed());
    }
    // SAFETY: OpenThread returned this checked, uniquely owned handle.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

// qual:allow(unsafe) reason: "ToolHelp reads a correctly sized local entry while the owned snapshot stays live; enumeration is bounded and ambiguous children fail closed."
fn only_thread(snapshot: &OwnedHandle, process: u32) -> Result<u32, Error> {
    let mut entry = THREADENTRY32 {
        dwSize: std::mem::size_of::<THREADENTRY32>() as u32,
        ..Default::default()
    };
    let mut found = None;
    // SAFETY: the snapshot is live and entry has the required size.
    let mut more = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) };
    for _ in 0..MAX_SNAPSHOT_THREADS {
        if more == 0 {
            // SAFETY: queried immediately after the failed ToolHelp call.
            if unsafe { GetLastError() } != ERROR_NO_MORE_FILES {
                return Err(super::super::super::failed());
            }
            return found.ok_or_else(super::super::super::failed);
        }
        if entry.th32OwnerProcessID == process && found.replace(entry.th32ThreadID).is_some() {
            return Err(super::super::super::failed());
        }
        // SAFETY: the same live snapshot and correctly sized local entry.
        more = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) };
    }
    Err(super::super::super::failed())
}

// qual:allow(unsafe) reason: "ResumeThread receives only this suspended child's uniquely identified primary thread, after job assignment succeeded; its prior suspend count is checked."
pub(super) fn resume(process: u32) -> Result<(), Error> {
    let thread = primary(process)?;
    // SAFETY: the owned primary-thread handle remains live through the call.
    if unsafe { ResumeThread(thread.as_raw_handle()) } != 1 {
        return Err(super::super::super::failed());
    }
    Ok(())
}
