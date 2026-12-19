//! Platform-specific atomic-CLOEXEC wake and wait primitives for Unix PTY writers.
//!
//! On Apple platforms, `kqueue` descriptors are never inherited across `fork`
//! or `exec`, eliminating any descriptor-leak window while avoiding pipe
//! descriptors altogether. On Linux and other Unix systems, `pipe2` with
//! `O_CLOEXEC | O_NONBLOCK` creates both wake pipe ends atomically.

use std::io;
use std::os::fd::{BorrowedFd, OwnedFd};
use std::sync::Arc;

use crate::error::SessionError;

/// Handle used by the foreground thread to wake the writer's wait immediately.
#[derive(Clone)]
pub(crate) struct UnixWake {
    #[cfg(target_vendor = "apple")]
    kq: Arc<OwnedFd>,
    #[cfg(not(target_vendor = "apple"))]
    write_end: Arc<OwnedFd>,
}

/// Waiter owned exclusively by the PTY writer thread.
pub(crate) struct UnixWaiter {
    #[cfg(target_vendor = "apple")]
    kq: Arc<OwnedFd>,
    #[cfg(not(target_vendor = "apple"))]
    read_end: OwnedFd,
}

#[cfg(target_vendor = "apple")]
mod platform {
    use std::io;
    use std::mem::MaybeUninit;
    use std::os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd};
    use std::ptr::null_mut;
    use std::sync::Arc;
    use std::time::Duration;

    use rustix::buffer::spare_capacity;
    use rustix::event::kqueue::{self, EventFilter, EventFlags, UserDefinedFlags, UserFlags};

    use super::{UnixWaiter, UnixWake};
    use crate::error::{SessionError, reader_error};

    const WAKE_IDENT: isize = 1;
    const KEVENT_BATCH: usize = 2;

    pub(super) fn create_wait_pair() -> Result<(UnixWaiter, UnixWake), SessionError> {
        let kq = kqueue::kqueue().map_err(|err| reader_error(&io::Error::from(err)))?;
        let register = kqueue::Event::new(
            EventFilter::User {
                ident: WAKE_IDENT,
                flags: UserFlags::empty(),
                user_flags: UserDefinedFlags::new(0),
            },
            EventFlags::ADD | EventFlags::CLEAR,
            null_mut(),
        );
        kevent_apply(kq.as_fd(), &[register]).map_err(|err| reader_error(&err))?;
        let kq = Arc::new(kq);
        Ok((
            UnixWaiter {
                kq: Arc::clone(&kq),
            },
            UnixWake { kq },
        ))
    }

    pub(super) fn trigger_wake(kq: &OwnedFd) {
        let trigger = kqueue::Event::new(
            EventFilter::User {
                ident: WAKE_IDENT,
                flags: UserFlags::TRIGGER,
                user_flags: UserDefinedFlags::new(0),
            },
            EventFlags::empty(),
            null_mut(),
        );
        let _ = kevent_apply(kq.as_fd(), &[trigger]);
    }

    pub(super) fn wait_writable_or_wake(kq: &OwnedFd, pty_fd: BorrowedFd<'_>) -> io::Result<()> {
        let watch = kqueue::Event::new(
            EventFilter::Write(pty_fd.as_raw_fd()),
            EventFlags::ADD | EventFlags::ENABLE | EventFlags::ONESHOT,
            null_mut(),
        );
        let mut events = Vec::with_capacity(KEVENT_BATCH);
        loop {
            events.clear();
            match kevent_once(kq.as_fd(), &[watch], &mut events) {
                Ok(()) => return check_kevent_errors(&events),
                Err(rustix::io::Errno::INTR) => continue,
                Err(err) => return Err(io::Error::from(err)),
            }
        }
    }

    fn check_kevent_errors(events: &[kqueue::Event]) -> io::Result<()> {
        for event in events {
            let is_error = (event.flags().bits() & EventFlags::ERROR.bits()) != 0;
            if is_error && event.data() != 0 {
                return Err(io::Error::from_raw_os_error(event.data() as i32));
            }
        }
        Ok(())
    }

    fn kevent_apply(kq: BorrowedFd<'_>, changes: &[kqueue::Event]) -> io::Result<()> {
        let mut empty: [MaybeUninit<kqueue::Event>; 0] = [];
        // SAFETY: `changes` references only `EVFILT_USER` (no borrowed fd) with zero timeout.
        unsafe { kqueue::kevent(kq, changes, &mut empty[..], Some(Duration::ZERO)) }
            .map(|_| ())
            .map_err(io::Error::from)
    }

    fn kevent_once(
        kq: BorrowedFd<'_>,
        changes: &[kqueue::Event],
        events: &mut Vec<kqueue::Event>,
    ) -> Result<(), rustix::io::Errno> {
        // SAFETY: `changes` references a `BorrowedFd` that remains open for
        // the entire synchronous `kevent` call.
        unsafe { kqueue::kevent(kq, changes, spare_capacity(events), None) }.map(|_| ())
    }
}

#[cfg(not(target_vendor = "apple"))]
mod platform {
    use std::io;
    use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
    use std::sync::Arc;

    use rustix::event::{PollFd, PollFlags};
    use rustix::pipe::{PipeFlags, pipe_with};

    use super::{UnixWaiter, UnixWake};
    use crate::error::{SessionError, reader_error};

    const WAKE_DRAIN_BYTES: usize = 64;

    pub(super) fn create_wait_pair() -> Result<(UnixWaiter, UnixWake), SessionError> {
        let (read_end, write_end) = pipe_with(PipeFlags::CLOEXEC | PipeFlags::NONBLOCK)
            .map_err(|err| reader_error(&io::Error::from(err)))?;
        Ok((
            UnixWaiter { read_end },
            UnixWake {
                write_end: Arc::new(write_end),
            },
        ))
    }

    pub(super) fn trigger_wake(write_end: &OwnedFd) {
        let _ = rustix::io::write(write_end, &[1u8]);
    }

    pub(super) fn wait_writable_or_wake(
        read_end: &OwnedFd,
        pty_fd: BorrowedFd<'_>,
    ) -> io::Result<()> {
        let wake_fd = read_end.as_fd();
        let mut fds = [
            PollFd::new(&pty_fd, PollFlags::OUT),
            PollFd::new(&wake_fd, PollFlags::IN),
        ];
        loop {
            match rustix::event::poll(&mut fds, None) {
                Ok(_) => break,
                Err(rustix::io::Errno::INTR) => continue,
                Err(err) => return Err(io::Error::from(err)),
            }
        }
        if (fds[1].revents().bits() & PollFlags::IN.bits()) != 0 {
            let mut scratch = [0u8; WAKE_DRAIN_BYTES];
            while matches!(
                rustix::io::read(wake_fd, &mut scratch),
                Ok(n) if n > 0
            ) {}
        }
        Ok(())
    }
}

pub(crate) fn create_wait_pair() -> Result<(UnixWaiter, UnixWake), SessionError> {
    platform::create_wait_pair()
}

impl UnixWake {
    pub(crate) fn wake(&self) {
        #[cfg(target_vendor = "apple")]
        platform::trigger_wake(&self.kq);
        #[cfg(not(target_vendor = "apple"))]
        platform::trigger_wake(&self.write_end);
    }
}

impl UnixWaiter {
    pub(crate) fn wait_writable_or_wake(&self, pty_fd: BorrowedFd<'_>) -> io::Result<()> {
        #[cfg(target_vendor = "apple")]
        return platform::wait_writable_or_wake(&self.kq, pty_fd);
        #[cfg(not(target_vendor = "apple"))]
        return platform::wait_writable_or_wake(&self.read_end, pty_fd);
    }
}
