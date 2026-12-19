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
/// batch currently being written to the PTY). A single write into an empty queue
/// is still accepted so a large paste on an idle session is not silently lost.
pub(crate) const MAX_QUEUED_WRITE_BYTES: usize = 8 * 1024 * 1024;

/// Dedicated bounded headroom for small emulator control replies (such as DSR
/// or OSC 52 responses) so a large paste in flight cannot starve them.
pub(crate) const CONTROL_REPLY_HEADROOM_BYTES: usize = 64 * 1024;

/// Why a non-blocking PTY write could not be queued.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum WriteError {
    /// The bounded queue has no remaining budget for another write right now.
    QueueFull,
    /// The session closed or its writer thread recorded an I/O failure.
    Failed(String),
}

impl WriteError {
    pub(crate) fn message(&self) -> &str {
        match self {
            Self::QueueFull => "terminal input queue is full",
            Self::Failed(message) => message,
        }
    }

    pub(crate) fn is_temporary(&self) -> bool {
        matches!(self, Self::QueueFull)
    }
}

struct QueuedBatch {
    bytes: Vec<u8>,
    control: bool,
}

struct WriterQueue {
    pending: VecDeque<QueuedBatch>,
    queued_bytes: usize,
    control_bytes: usize,
    closed: bool,
    error: Option<String>,
    reported: bool,
}

impl WriterQueue {
    fn new() -> Self {
        Self {
            pending: VecDeque::new(),
            queued_bytes: 0,
            control_bytes: 0,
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
    control_max_bytes: usize,
}

impl SessionWriter {
    /// Start the session's dedicated writer thread with the default byte bounds.
    pub(crate) fn spawn(writer: Box<dyn Write + Send>) -> Result<Self, SessionError> {
        Self::spawn_with_limits(writer, MAX_QUEUED_WRITE_BYTES, CONTROL_REPLY_HEADROOM_BYTES)
    }

    /// Start the dedicated writer thread with explicit pending byte bounds.
    pub(crate) fn spawn_with_limits(
        writer: Box<dyn Write + Send>,
        max_bytes: usize,
        control_max_bytes: usize,
    ) -> Result<Self, SessionError> {
        let state = Arc::new((Mutex::new(WriterQueue::new()), Condvar::new()));
        let worker_state = Arc::clone(&state);
        std::thread::Builder::new()
            .name("subspace-terminal-writer".to_owned())
            .spawn(move || write_until_closed(writer, &worker_state))
            .map_err(|err| reader_error(&err))?;
        Ok(Self {
            state,
            max_bytes,
            control_max_bytes,
        })
    }

    /// Queue user input to be written to the PTY in strict FIFO order without blocking.
    pub(crate) fn write(&self, bytes: &[u8]) -> Result<(), WriteError> {
        self.enqueue(bytes, false)
    }

    /// Queue an emulator control reply using its dedicated bounded headroom.
    pub(crate) fn write_reply(&self, bytes: &[u8]) -> Result<(), WriteError> {
        self.enqueue(bytes, true)
    }

    fn enqueue(&self, bytes: &[u8], control: bool) -> Result<(), WriteError> {
        let Ok(mut queue) = self.state.0.lock() else {
            return Err(WriteError::Failed(
                "the session writer lock is unavailable".to_owned(),
            ));
        };
        if let Some(message) = queue.error.clone() {
            return Err(WriteError::Failed(message));
        }
        if queue.closed {
            return Err(WriteError::Failed("the session has closed".to_owned()));
        }
        if bytes.is_empty() {
            return Ok(());
        }
        self.reserve_budget(&mut queue, bytes.len(), control)?;
        queue.pending.push_back(QueuedBatch {
            bytes: bytes.to_vec(),
            control,
        });
        self.state.1.notify_one();
        Ok(())
    }

    fn reserve_budget(
        &self,
        queue: &mut WriterQueue,
        len: usize,
        control: bool,
    ) -> Result<(), WriteError> {
        if control {
            let next = queue.control_bytes.saturating_add(len);
            if next > self.control_max_bytes {
                return Err(WriteError::QueueFull);
            }
            queue.control_bytes = next;
            return Ok(());
        }
        let next = queue.queued_bytes.saturating_add(len);
        if queue.queued_bytes > 0 && next > self.max_bytes {
            return Err(WriteError::QueueFull);
        }
        queue.queued_bytes = next;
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
            queue.pending.clear();
            queue.queued_bytes = 0;
            queue.control_bytes = 0;
            queue.closed = true;
            self.state.1.notify_one();
        }
    }
}

fn write_until_closed(mut writer: Box<dyn Write + Send>, state: &(Mutex<WriterQueue>, Condvar)) {
    while let Some(batch) = pop_next(state) {
        let result = writer.write_all(&batch.bytes).and_then(|()| writer.flush());
        if !finish_batch(state, batch.bytes.len(), batch.control, result) {
            break;
        }
    }
}

fn pop_next(state: &(Mutex<WriterQueue>, Condvar)) -> Option<QueuedBatch> {
    let mut queue = state.0.lock().ok()?;
    while queue.pending.is_empty() && !queue.closed {
        queue = state.1.wait(queue).ok()?;
    }
    if queue.closed {
        return None;
    }
    queue.pending.pop_front()
}

fn finish_batch(
    state: &(Mutex<WriterQueue>, Condvar),
    len: usize,
    control: bool,
    result: std::io::Result<()>,
) -> bool {
    let Ok(mut queue) = state.0.lock() else {
        return false;
    };
    match result {
        Ok(()) => {
            if control {
                queue.control_bytes = queue.control_bytes.saturating_sub(len);
            } else {
                queue.queued_bytes = queue.queued_bytes.saturating_sub(len);
            }
            true
        }
        Err(error) => {
            queue.pending.clear();
            queue.queued_bytes = 0;
            queue.control_bytes = 0;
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

    use super::{SessionWriter, WriteError};

    struct BlockingWriter {
        gate: Arc<(Mutex<bool>, Condvar)>,
        entered: Arc<(Mutex<bool>, Condvar)>,
        written: Arc<Mutex<Vec<u8>>>,
        dropped: Arc<(Mutex<bool>, Condvar)>,
    }

    impl BlockingWriter {
        fn new() -> (Self, WriterHandles) {
            let gate = Arc::new((Mutex::new(false), Condvar::new()));
            let entered = Arc::new((Mutex::new(false), Condvar::new()));
            let written = Arc::new(Mutex::new(Vec::new()));
            let dropped = Arc::new((Mutex::new(false), Condvar::new()));
            let sink = Self {
                gate: Arc::clone(&gate),
                entered: Arc::clone(&entered),
                written: Arc::clone(&written),
                dropped: Arc::clone(&dropped),
            };
            (
                sink,
                WriterHandles {
                    gate,
                    entered,
                    written,
                    dropped,
                },
            )
        }
    }

    struct WriterHandles {
        gate: Arc<(Mutex<bool>, Condvar)>,
        entered: Arc<(Mutex<bool>, Condvar)>,
        written: Arc<Mutex<Vec<u8>>>,
        dropped: Arc<(Mutex<bool>, Condvar)>,
    }

    fn wait_flag(flag: &(Mutex<bool>, Condvar)) {
        let mut guard = flag.0.lock().unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while !*guard {
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(!remaining.is_zero(), "timed out waiting for writer flag");
            let (next, _) = flag.1.wait_timeout(guard, remaining).unwrap();
            guard = next;
        }
    }

    fn set_flag(flag: &(Mutex<bool>, Condvar)) {
        *flag.0.lock().unwrap() = true;
        flag.1.notify_all();
    }

    fn wait_written(written: &Mutex<Vec<u8>>, expected: &[u8]) {
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && written.lock().unwrap().as_slice() != expected {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(written.lock().unwrap().as_slice(), expected);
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

    impl Drop for BlockingWriter {
        fn drop(&mut self) {
            if let Ok(mut gone) = self.dropped.0.lock() {
                *gone = true;
                self.dropped.1.notify_all();
            }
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
    fn writer_rejects_writes_past_byte_limit_without_blocking_and_frees_capacity() {
        let (sink, handles) = BlockingWriter::new();
        let writer = SessionWriter::spawn_with_limits(Box::new(sink), 16, 16).unwrap();

        writer.write(b"0123456789").unwrap();
        wait_flag(&handles.entered);

        // 10 bytes are in flight; adding 7 more exceeds the 16-byte cap immediately.
        assert_eq!(writer.write(b"1234567"), Err(WriteError::QueueFull));

        // Unblocking frees the 10-byte batch so the exact 7-byte write now fits.
        set_flag(&handles.gate);
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut accepted = false;
        while Instant::now() < deadline {
            if writer.write(b"1234567").is_ok() {
                accepted = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(accepted, "7-byte retry must succeed once capacity is freed");
        wait_written(&handles.written, b"01234567891234567");
        drop(writer);
        wait_flag(&handles.dropped);
    }

    #[test]
    fn writer_accepts_single_oversized_write_when_idle_and_reserves_control_headroom() {
        let (sink, handles) = BlockingWriter::new();
        let writer = SessionWriter::spawn_with_limits(Box::new(sink), 16, 16).unwrap();

        // Empty queue accepts a single write larger than max_bytes.
        writer.write(b"0123456789abcdefghij").unwrap();
        wait_flag(&handles.entered);

        // Additional normal writes are rejected while that oversized batch is in flight.
        assert_eq!(writer.write(b"x"), Err(WriteError::QueueFull));

        // Small emulator control replies still get through in strict FIFO order.
        writer.write_reply(b"\x1b[1;1R").unwrap();
        set_flag(&handles.gate);
        wait_written(&handles.written, b"0123456789abcdefghij\x1b[1;1R");
        drop(writer);
        wait_flag(&handles.dropped);
    }

    #[test]
    fn dropping_writer_discards_unsent_pending_batches() {
        let (sink, handles) = BlockingWriter::new();
        let writer = SessionWriter::spawn_with_limits(Box::new(sink), 64, 16).unwrap();

        writer.write(b"first").unwrap();
        wait_flag(&handles.entered);
        writer.write(b"never-sent").unwrap();

        // Closing the session drops the handle before batch 2 starts.
        drop(writer);
        set_flag(&handles.gate);
        wait_flag(&handles.dropped);
        assert_eq!(handles.written.lock().unwrap().as_slice(), b"first");
    }

    #[test]
    fn write_error_stays_available_for_take_error_after_failed_write() {
        let writer = SessionWriter::spawn_with_limits(Box::new(FailingWriter), 64, 16).unwrap();
        writer.write(b"paste").unwrap();

        let deadline = Instant::now() + Duration::from_secs(2);
        let mut write_failed = false;
        while Instant::now() < deadline {
            if let Err(WriteError::Failed(msg)) = writer.write(b"mouse") {
                assert!(msg.contains("broken pty pipe"), "{msg}");
                write_failed = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(write_failed, "subsequent write must see the worker failure");

        let message = writer
            .take_error()
            .expect("a failed write must not swallow the unreported error for take_error");
        assert!(message.contains("broken pty pipe"), "{message}");
        assert!(
            writer.take_error().is_none(),
            "reported error must surface once via take_error"
        );
    }
}
