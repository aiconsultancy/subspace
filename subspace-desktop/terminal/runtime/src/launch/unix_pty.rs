//! Unix non-blocking PTY I/O, atomic-CLOEXEC wake waiting, and termios interrupt helpers.
//!
//! Keeping PTY reads and writes non-blocking lets tab close and `Ctrl+C` wake
//! a stalled writer thread immediately instead of waiting inside a blocking
//! `write(2)` syscall while the kernel PTY input buffer is full.

mod wake;

use std::ffi::CString;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, BorrowedFd, OwnedFd, RawFd};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use portable_pty::MasterPty;
use rustix::event::{PollFd, PollFlags};
use rustix::fs::{Mode, OFlags, fcntl_getfl, fcntl_setfl};
use rustix::process::{Signal, kill_process_group};
use rustix::termios::{LocalModes, QueueSelector, SpecialCodeIndex, tcflush, tcgetattr, tcgetpgrp};

pub(crate) use wake::UnixWake;
use wake::{UnixWaiter, create_wait_pair};

use crate::error::{SessionError, reader_error};

/// ASCII ETX (`Ctrl+C`) matched against the PTY's configured `VINTR` byte.
const CTRL_C_BYTE: u8 = 0x03;

/// File creation mode argument for opening an existing PTY slave path (`O_CREAT` is not set).
const SLAVE_OPEN_MODE: Mode = Mode::empty();

/// Non-blocking reader, cancellable writer, and wake handle backed by
/// independent atomic-CLOEXEC duplicated descriptors on the PTY master.
pub(crate) struct UnixPtyChannels {
    pub(crate) writer: UnixPtyWriter,
    pub(crate) wake: UnixWake,
    pub(crate) reader: UnixPtyReader,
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

/// Result of attempting an out-of-band `SIGINT` fallback when the PTY master
/// write returns `WouldBlock`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InterruptOutcome {
    /// Out-of-band `SIGINT` was not sent (`ISIG` disabled, `VINTR != 0x03`,
    /// `NOFLSH` clear while slave input flush failed, or `killpg` failed).
    /// Callers must leave `0x03` on the normal PTY write path.
    NotSent,
    /// `SIGINT` was delivered after flushing unread slave input (`NOFLSH` clear).
    SentAndFlushed,
    /// `SIGINT` was delivered with `NOFLSH` set (unread input intentionally kept).
    SentNoFlush,
}

/// Non-blocking PTY master writer paired with an atomic-CLOEXEC waiter.
///
/// Closing `file` removes any `kqueue` write registration on Apple platforms
/// even if a cloned `UnixWake` still holds the `kqueue` descriptor.
pub(crate) struct UnixPtyWriter {
    waiter: UnixWaiter,
    file: File,
    slave_path: Option<CString>,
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
        let result = self.waiter.wait_writable_or_wake(self.file.as_fd());
        if let Some(flag) = &self.blocked {
            flag.store(false, Ordering::SeqCst);
        }
        result
    }

    /// Deliver `SIGINT` directly to the PTY's foreground process group when
    /// `ISIG` is enabled and `VINTR` is `0x03` (`Ctrl+C`).
    ///
    /// When `NOFLSH` is clear, unread slave input must be flushed via `TCIFLUSH`
    /// before signalling; if flushing fails, no signal is sent so `Ctrl+C` stays
    /// on the normal PTY path instead of leaving cancelled paste bytes behind.
    pub(crate) fn signal_foreground_interrupt(&self) -> InterruptOutcome {
        let Ok(termios) = tcgetattr(self.file.as_fd()) else {
            return InterruptOutcome::NotSent;
        };
        let modes = termios.local_modes.bits();
        let isig_ctrl_c = (modes & LocalModes::ISIG.bits()) != 0
            && termios.special_codes[SpecialCodeIndex::VINTR] == CTRL_C_BYTE;
        let Ok(fg_pgrp) = tcgetpgrp(self.file.as_fd()) else {
            return InterruptOutcome::NotSent;
        };
        if !isig_ctrl_c {
            return InterruptOutcome::NotSent;
        }
        let noflsh = (modes & LocalModes::NOFLSH.bits()) != 0;
        let flushed = noflsh
            || self.slave_path.as_deref().is_some_and(|path| {
                let flags = OFlags::NOCTTY | OFlags::NONBLOCK | OFlags::CLOEXEC;
                rustix::fs::openat(rustix::fs::CWD, path, OFlags::RDWR | flags, SLAVE_OPEN_MODE)
                    .or_else(|_| {
                        rustix::fs::openat(
                            rustix::fs::CWD,
                            path,
                            OFlags::RDONLY | flags,
                            SLAVE_OPEN_MODE,
                        )
                    })
                    .and_then(|fd| tcflush(fd.as_fd(), QueueSelector::IFlush))
                    .is_ok()
            });
        if !flushed || kill_process_group(fg_pgrp, Signal::INT).is_err() {
            return InterruptOutcome::NotSent;
        }
        if noflsh {
            InterruptOutcome::SentNoFlush
        } else {
            InterruptOutcome::SentAndFlushed
        }
    }
}

/// Duplicate the master PTY descriptor atomically with `FD_CLOEXEC` into
/// independent non-blocking reader and writer handles.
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
    let slave_path = rustix::pty::ptsname(writer_fd.as_fd(), Vec::new()).ok();
    let (waiter, wake) = create_wait_pair()?;
    Ok(Some(UnixPtyChannels {
        writer: UnixPtyWriter {
            waiter,
            file: File::from(writer_fd),
            slave_path,
            blocked,
        },
        wake,
        reader: UnixPtyReader {
            file: File::from(reader_fd),
        },
    }))
}

fn dup_raw_cloexec(raw_fd: RawFd) -> Result<OwnedFd, SessionError> {
    // SAFETY: Caller borrows `MasterPty`, which owns `raw_fd` for the duration
    // of this call; `F_DUPFD_CLOEXEC` atomically produces an independent `OwnedFd`.
    unsafe { rustix::io::fcntl_dupfd_cloexec(BorrowedFd::borrow_raw(raw_fd), 0) }
        .map_err(|err| reader_error(&io::Error::from(err)))
}

fn set_nonblocking(fd: BorrowedFd<'_>) -> Result<(), SessionError> {
    let flags = fcntl_getfl(fd).map_err(|err| reader_error(&io::Error::from(err)))?;
    fcntl_setfl(fd, flags | OFlags::NONBLOCK).map_err(|err| reader_error(&io::Error::from(err)))?;
    Ok(())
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

#[cfg(test)]
mod tests {
    use std::ffi::CString;
    use std::time::Duration;

    use portable_pty::{CommandBuilder, PtySize, native_pty_system};

    use super::{InterruptOutcome, open_nonblocking_channels};

    #[test]
    fn signal_foreground_interrupt_refuses_when_slave_flush_fails() {
        let pair = native_pty_system()
            .openpty(PtySize::default())
            .expect("pty pair should open");
        let mut command = CommandBuilder::new("/bin/sleep");
        command.arg("30");
        let mut child = pair
            .slave
            .spawn_command(command)
            .expect("sleep should spawn");
        drop(pair.slave);
        std::thread::sleep(Duration::from_millis(50));

        let mut channels = open_nonblocking_channels(&*pair.master, None)
            .expect("channels should open")
            .expect("unix pty should provide raw fd");

        channels.writer.slave_path = None;
        assert_eq!(
            channels.writer.signal_foreground_interrupt(),
            InterruptOutcome::NotSent,
            "missing slave path must refuse out-of-band SIGINT when NOFLSH is clear"
        );
        assert!(
            child.try_wait().expect("try_wait").is_none(),
            "foreground child must not be signalled without flushing unread input"
        );

        channels.writer.slave_path =
            Some(CString::new("/nonexistent/subspace-pty-slave").expect("cstring"));
        assert_eq!(
            channels.writer.signal_foreground_interrupt(),
            InterruptOutcome::NotSent,
            "unopenable slave path must refuse out-of-band SIGINT when NOFLSH is clear"
        );
        assert!(
            child.try_wait().expect("try_wait").is_none(),
            "foreground child must stay alive when slave reopen fails"
        );

        let _ = child.kill();
        let _ = child.wait();
    }
}
