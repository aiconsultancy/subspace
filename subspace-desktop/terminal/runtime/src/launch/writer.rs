//! Dedicated, byte-bounded PTY writer thread for a terminal session.
//!
//! Keeping PTY writes off the foreground thread avoids an AB-BA deadlock when a
//! large paste echoes back and fills the bounded output channel, while bounding
//! queued bytes stops a non-reading child from growing input memory unboundedly.

use std::collections::VecDeque;
use std::io::Write;
use std::sync::{Arc, Condvar, Mutex};

use crate::error::{SessionError, reader_error};

/// Maximum bytes held in a session's pending PTY write queue (including the
/// batch currently being written to the PTY).
pub(crate) const MAX_QUEUED_WRITE_BYTES: usize = 8 * 1024 * 1024;

struct WriterQueue {
    pending: VecDeque<Vec<u8>>,
    queued_bytes: usize,
    closed: bool,
    error: Option<String>,
    reported: bool,
}

impl WriterQueue {
    fn new() -> Self {
        Self {
            pending: VecDeque::new(),
            queued_bytes: 0,
            closed: false,
            error: None,
            reported: false,
        }
    }
}

/// Non-blocking handle to a session's dedicated PTY writer thread.
pub(crate) struct SessionWriter {
    state: Arc<(Mutex<WriterQueue>, Condvar)>,
    max_bytes: usize,
}

impl SessionWriter {
    /// Start the session's dedicated writer thread with the default byte bound.
    pub(crate) fn spawn(writer: Box<dyn Write + Send>) -> Result<Self, SessionError> {
        Self::spawn_with_limit(writer, MAX_QUEUED_WRITE_BYTES)
    }

    /// Start the dedicated writer thread with an explicit pending byte bound.
    pub(crate) fn spawn_with_limit(
        writer: Box<dyn Write + Send>,
        max_bytes: usize,
    ) -> Result<Self, SessionError> {
        let state = Arc::new((Mutex::new(WriterQueue::new()), Condvar::new()));
        let worker_state = Arc::clone(&state);
        std::thread::Builder::new()
            .name("subspace-terminal-writer".to_owned())
            .spawn(move || write_until_closed(writer, &worker_state))
            .map_err(|err| reader_error(&err))?;
        Ok(Self { state, max_bytes })
    }

    /// Queue bytes to be written to the PTY in strict FIFO order without blocking.
    pub(crate) fn write(&self, bytes: &[u8]) -> Result<(), String> {
        let Ok(mut queue) = self.state.0.lock() else {
            return Err("the session writer lock is unavailable".to_owned());
        };
        if let Some(message) = queue.error.clone() {
            queue.reported = true;
            return Err(message);
        }
        if queue.closed {
            return Err("the session has closed".to_owned());
        }
        if bytes.is_empty() {
            return Ok(());
        }
        if queue.queued_bytes.saturating_add(bytes.len()) > self.max_bytes {
            return Err("terminal input queue is full".to_owned());
        }
        queue.queued_bytes = queue.queued_bytes.saturating_add(bytes.len());
        queue.pending.push_back(bytes.to_vec());
        self.state.1.notify_one();
        Ok(())
    }

    /// Return the first unreported asynchronous write error from the worker thread.
    pub(crate) fn take_error(&self) -> Option<String> {
        let mut queue = self.state.0.lock().ok()?;
        let message = queue.error.clone()?;
        if queue.reported {
            return None;
        }
        queue.reported = true;
        Some(message)
    }
}

impl Drop for SessionWriter {
    fn drop(&mut self) {
        if let Ok(mut queue) = self.state.0.lock() {
            queue.closed = true;
            self.state.1.notify_one();
        }
    }
}

fn write_until_closed(mut writer: Box<dyn Write + Send>, state: &(Mutex<WriterQueue>, Condvar)) {
    while let Some(bytes) = pop_next(state) {
        let result = writer.write_all(&bytes).and_then(|()| writer.flush());
        if !finish_batch(state, bytes.len(), result) {
            break;
        }
    }
}

fn pop_next(state: &(Mutex<WriterQueue>, Condvar)) -> Option<Vec<u8>> {
    let mut queue = state.0.lock().ok()?;
    while queue.pending.is_empty() && !queue.closed {
        queue = state.1.wait(queue).ok()?;
    }
    queue.pending.pop_front()
}

fn finish_batch(
    state: &(Mutex<WriterQueue>, Condvar),
    len: usize,
    result: std::io::Result<()>,
) -> bool {
    let Ok(mut queue) = state.0.lock() else {
        return false;
    };
    match result {
        Ok(()) => {
            queue.queued_bytes = queue.queued_bytes.saturating_sub(len);
            true
        }
        Err(error) => {
            queue.pending.clear();
            queue.queued_bytes = 0;
            queue.error = Some(error.to_string());
            queue.closed = true;
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::{self, Write};
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};

    use super::SessionWriter;

    struct BlockingWriter {
        gate: Arc<(Mutex<bool>, Condvar)>,
        entered: Arc<(Mutex<bool>, Condvar)>,
        written: Arc<Mutex<Vec<u8>>>,
    }

    impl Write for BlockingWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if let Ok(mut flag) = self.entered.0.lock() {
                *flag = true;
                self.entered.1.notify_all();
            }
            let mut open = self.gate.0.lock().unwrap();
            while !*open {
                open = self.gate.1.wait(open).unwrap();
            }
            self.written.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct FailingWriter;

    impl Write for FailingWriter {
        fn write(&mut self, _buf: &[u8]) -> io::Result<usize> {
            Err(io::Error::new(io::ErrorKind::BrokenPipe, "broken pty pipe"))
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn writer_rejects_writes_past_byte_limit_without_blocking() {
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let written = Arc::new(Mutex::new(Vec::new()));
        let sink = BlockingWriter {
            gate: Arc::clone(&gate),
            entered: Arc::clone(&entered),
            written: Arc::clone(&written),
        };
        let writer = SessionWriter::spawn_with_limit(Box::new(sink), 16).unwrap();

        writer.write(b"0123456789").unwrap();
        let mut started = entered.0.lock().unwrap();
        while !*started {
            started = entered.1.wait(started).unwrap();
        }
        drop(started);

        // 10 bytes are in flight; adding 7 more exceeds the 16-byte cap immediately.
        let err = writer.write(b"1234567").unwrap_err();
        assert!(err.contains("full"), "expected full-queue error, got {err}");

        // Unblocking the writer drains the in-flight batch and allows new writes again.
        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if writer.write(b"ok").is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        drop(writer);
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && written.lock().unwrap().as_slice() != b"0123456789ok" {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(written.lock().unwrap().as_slice(), b"0123456789ok");
    }

    #[test]
    fn writer_failure_surfaces_via_take_error_without_another_write() {
        let writer = SessionWriter::spawn_with_limit(Box::new(FailingWriter), 64).unwrap();
        writer.write(b"paste").unwrap();

        let deadline = Instant::now() + Duration::from_secs(2);
        let mut surfaced = None;
        while Instant::now() < deadline {
            if let Some(error) = writer.take_error() {
                surfaced = Some(error);
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let message =
            surfaced.expect("asynchronous writer failure must surface without another write");
        assert!(message.contains("broken pty pipe"), "{message}");
        assert!(
            writer.take_error().is_none(),
            "reported error must surface once via take_error"
        );
    }
}
