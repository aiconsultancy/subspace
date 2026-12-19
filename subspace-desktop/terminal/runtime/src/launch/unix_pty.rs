//! Unix non-blocking PTY I/O, poll wake-pipe, and termios interrupt helpers.
//!
//! Keeping PTY reads and writes non-blocking behind `poll(2)` lets tab close
//! and `Ctrl+C` wake a stalled writer thread immediately instead of waiting
//! inside a blocking `write(2)` syscall while the kernel PTY input buffer is
//! full.

use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, BorrowedFd, OwnedFd, RawFd};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use portable_pty::MasterPty;
use rustix::event::{PollFd, PollFlags};
use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};
use rustix::io::{FdFlags, fcntl_setfd};
use rustix::process::{Signal, kill_process_group};
use rustix::termios::{LocalModes, SpecialCodeIndex, tcgetattr, tcgetpgrp};

use crate::error::{SessionError, reader_error};

/// Stack buffer size used to drain pending wake-pipe notifications.
const WAKE_DRAIN_BYTES: usize = 64;

/// ASCII ETX (`Ctrl+C`) matched against the PTY's configured `VINTR` byte.
const CTRL_C_BYTE: u8 = 0x03;

/// Non-blocking reader, cancellable writer, and wake handle backed by
/// independent duplicated descriptors on the PTY master.
pub(crate) struct UnixPtyChannels {
    pub(crate) writer: UnixPtyWriter,
    pub(crate) wake: UnixWake,
    pub(crate) reader: UnixPtyReader,
}

/// Handle used by the foreground thread to wake the writer's `poll(2)` wait.
#[derive(Clone)]
pub(crate) struct UnixWake(Arc<OwnedFd>);

impl UnixWake {
    pub(crate) fn wake(&self) {
        let _ = rustix::io::write(&*self.0, &[1u8]);
    }
}

/// Reader wrapper that polls on `WouldBlock` so sharing `O_NONBLOCK` on the
/// PTY master open file description never busy-spins.
pub(crate) struct UnixPtyReader {
    file: File,
}

impl Read for UnixPtyReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            match self.file.read(buf) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    wait_readable(self.file.as_fd())?;
                }
                other => return other,
            }
        }
    }
}

/// Non-blocking PTY master writer paired with a self-pipe wake read end.
pub(crate) struct UnixPtyWriter {
    file: File,
    wake_read: OwnedFd,
    blocked: Option<Arc<AtomicBool>>,
}

impl UnixPtyWriter {
    pub(crate) fn try_write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.file.write(bytes)
    }

    pub(crate) fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }

    pub(crate) fn wait_writable_or_wake(&mut self) -> io::Result<()> {
        if let Some(flag) = &self.blocked {
            flag.store(true, Ordering::SeqCst);
        }
        let result = poll_writable_or_wake(self.file.as_fd(), self.wake_read.as_fd());
        if let Some(flag) = &self.blocked {
            flag.store(false, Ordering::SeqCst);
        }
        if result? {
            drain_wake_pipe(self.wake_read.as_fd());
        }
        Ok(())
    }

    /// Whether the kernel PTY line discipline currently translates `0x03` into
    /// `SIGINT` for the foreground process group.
    pub(crate) fn isig_ctrl_c_enabled(&self) -> bool {
        isig_ctrl_c_enabled(self.file.as_fd())
    }

    /// Deliver `SIGINT` directly to the PTY's foreground process group when
    /// `ISIG` is enabled and `VINTR` is `0x03` (`Ctrl+C`), breaking a full
    /// kernel PTY input buffer that would otherwise refuse `0x03`.
    pub(crate) fn signal_foreground_interrupt(&self) -> bool {
        if !self.isig_ctrl_c_enabled() {
            return false;
        }
        let Ok(fg_pgrp) = tcgetpgrp(self.file.as_fd()) else {
            return false;
        };
        kill_process_group(fg_pgrp, Signal::INT).is_ok()
    }
}

/// Duplicate the master PTY descriptor into independent non-blocking reader
/// and writer handles with a wake pipe for cancellable writes.
pub(crate) fn open_nonblocking_channels(
    master: &dyn MasterPty,
    blocked: Option<Arc<AtomicBool>>,
) -> Result<Option<UnixPtyChannels>, SessionError> {
    let Some(raw_fd) = master.as_raw_fd() else {
        return Ok(None);
    };
    let writer_fd = dup_raw_cloexec(raw_fd)?;
    let reader_fd = dup_raw_cloexec(raw_fd)?;
    set_nonblocking(writer_fd.as_fd())?;
    let (wake_read, wake_write) = create_wake_pipe()?;
    Ok(Some(UnixPtyChannels {
        writer: UnixPtyWriter {
            file: File::from(writer_fd),
            wake_read,
            blocked,
        },
        wake: UnixWake(Arc::new(wake_write)),
        reader: UnixPtyReader {
            file: File::from(reader_fd),
        },
    }))
}

fn dup_raw_cloexec(raw_fd: RawFd) -> Result<OwnedFd, SessionError> {
    // SAFETY: Caller borrows `MasterPty`, which owns `raw_fd` for the duration
    // of this call; `dup` immediately produces an independent `OwnedFd`.
    let dup =
        unsafe { rustix::io::dup(BorrowedFd::borrow_raw(raw_fd)) }.map_err(errno_to_session)?;
    fcntl_setfd(dup.as_fd(), FdFlags::CLOEXEC).map_err(errno_to_session)?;
    Ok(dup)
}

fn set_nonblocking(fd: BorrowedFd<'_>) -> Result<(), SessionError> {
    let flags = fcntl_getfl(fd).map_err(errno_to_session)?;
    fcntl_setfl(fd, flags | OFlags::NONBLOCK).map_err(errno_to_session)?;
    Ok(())
}

fn create_wake_pipe() -> Result<(OwnedFd, OwnedFd), SessionError> {
    let (read_end, write_end) = rustix::pipe::pipe().map_err(errno_to_session)?;
    for fd in [read_end.as_fd(), write_end.as_fd()] {
        fcntl_setfd(fd, FdFlags::CLOEXEC).map_err(errno_to_session)?;
        set_nonblocking(fd)?;
    }
    Ok((read_end, write_end))
}

fn wait_readable(fd: BorrowedFd<'_>) -> io::Result<()> {
    let mut fds = [PollFd::new(&fd, PollFlags::IN)];
    loop {
        match rustix::event::poll(&mut fds, None) {
            Ok(_) => return Ok(()),
            Err(rustix::io::Errno::INTR) => continue,
            Err(err) => return Err(io::Error::from(err)),
        }
    }
}

fn poll_writable_or_wake(pty_fd: BorrowedFd<'_>, wake_fd: BorrowedFd<'_>) -> io::Result<bool> {
    let mut fds = [
        PollFd::new(&pty_fd, PollFlags::OUT),
        PollFd::new(&wake_fd, PollFlags::IN),
    ];
    loop {
        match rustix::event::poll(&mut fds, None) {
            Ok(_) => return Ok(fds[1].revents().contains(PollFlags::IN)),
            Err(rustix::io::Errno::INTR) => continue,
            Err(err) => return Err(io::Error::from(err)),
        }
    }
}

fn drain_wake_pipe(wake_fd: BorrowedFd<'_>) {
    let mut scratch = [0u8; WAKE_DRAIN_BYTES];
    loop {
        match rustix::io::read(wake_fd, &mut scratch) {
            Ok(0) => break,
            Ok(_) => continue,
            Err(rustix::io::Errno::INTR) => continue,
            Err(_) => break,
        }
    }
}

fn isig_ctrl_c_enabled(fd: BorrowedFd<'_>) -> bool {
    let Ok(termios) = tcgetattr(fd) else {
        return false;
    };
    termios.local_modes.contains(LocalModes::ISIG)
        && termios.special_codes[SpecialCodeIndex::VINTR] == CTRL_C_BYTE
}

fn errno_to_session(err: rustix::io::Errno) -> SessionError {
    reader_error(&io::Error::from(err))
}
