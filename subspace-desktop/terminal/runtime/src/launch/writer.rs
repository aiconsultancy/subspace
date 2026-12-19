//! Dedicated, byte-bounded, chunked PTY writer thread for a terminal session.
//!
//! Keeping PTY writes off the foreground thread avoids an AB-BA deadlock when a
//! large paste echoes back and fills the bounded output channel. Writing in
//! bounded chunks lets closing a tab or pressing Ctrl+C abort an in-flight bulk
//! write between chunks instead of continuing to stream megabytes to the child.

use std::collections::VecDeque;
use std::io::{self, Write};
use std::sync::{Arc, Condvar, Mutex};

#[cfg(unix)]
use super::unix_pty::{UnixPtyWriter, UnixWake};
use crate::error::{SessionError, reader_error};

/// Maximum bytes held in a session's pending PTY write queue (including the
/// unsent tail of the batch currently being written). A single write into an
/// empty queue is still accepted so an oversized paste on an idle session is
/// not rejected.
pub(crate) const MAX_QUEUED_WRITE_BYTES: usize = 8 * 1024 * 1024;

/// Dedicated bounded headroom for emulator control replies (such as DSR or
/// clipboard-read responses) so a large paste in flight cannot starve them.
pub(crate) const CONTROL_REPLY_HEADROOM_BYTES: usize = 64 * 1024;

/// Chunk size written per PTY syscall so close or Ctrl+C cancels large pastes
/// promptly between chunks and releases queue budget incrementally.
pub(crate) const WRITE_CHUNK_BYTES: usize = 1024;

/// ASCII ETX (`Ctrl+C`), treated as an interrupt that uses control headroom so
/// a stalled paste cannot drop it.
const CTRL_C: &[u8] = b"\x03";

/// Bracketed-paste closing sequence written before `Ctrl+C` when an in-flight
/// bracketed paste is cancelled mid-stream.
const BRACKETED_PASTE_END: &[u8] = b"\x1b[201~";

/// UTF-8 continuation-byte mask (`10xx_xxxx`) for keeping chunk boundaries on
/// character boundaries.
const UTF8_CONT_MASK: u8 = 0b1100_0000;
const UTF8_CONT_TAG: u8 = 0b1000_0000;
const MAX_UTF8_BACKUP: usize = 3;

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
    bracketed: bool,
    epoch: u64,
}

struct WriterQueue {
    pending: VecDeque<QueuedBatch>,
    queued_bytes: usize,
    control_bytes: usize,
    cancel_epoch: u64,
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
            cancel_epoch: 0,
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
    #[cfg(unix)]
    wake: Option<UnixWake>,
}

enum WriterSink {
    Blocking(Box<dyn Write + Send>),
    #[cfg(unix)]
    NonBlocking(UnixPtyWriter),
}

impl SessionWriter {
    /// Start the session's dedicated writer thread with the default byte bounds.
    pub(crate) fn spawn(writer: Box<dyn Write + Send>) -> Result<Self, SessionError> {
        Self::spawn_with_limits(writer, MAX_QUEUED_WRITE_BYTES, CONTROL_REPLY_HEADROOM_BYTES)
    }

    /// Start a Unix non-blocking writer thread that wakes immediately from
    /// `poll(2)` on close or `Ctrl+C`.
    #[cfg(unix)]
    pub(crate) fn spawn_unix(writer: UnixPtyWriter, wake: UnixWake) -> Result<Self, SessionError> {
        Self::spawn_sink(
            WriterSink::NonBlocking(writer),
            MAX_QUEUED_WRITE_BYTES,
            CONTROL_REPLY_HEADROOM_BYTES,
            Some(wake),
        )
    }

    /// Start the dedicated writer thread with explicit pending byte bounds.
    pub(crate) fn spawn_with_limits(
        writer: Box<dyn Write + Send>,
        max_bytes: usize,
        control_max_bytes: usize,
    ) -> Result<Self, SessionError> {
        Self::spawn_sink(
            WriterSink::Blocking(writer),
            max_bytes,
            control_max_bytes,
            #[cfg(unix)]
            None,
        )
    }

    fn spawn_sink(
        sink: WriterSink,
        max_bytes: usize,
        control_max_bytes: usize,
        #[cfg(unix)] wake: Option<UnixWake>,
    ) -> Result<Self, SessionError> {
        let state = Arc::new((Mutex::new(WriterQueue::new()), Condvar::new()));
        let worker_state = Arc::clone(&state);
        std::thread::Builder::new()
            .name("subspace-terminal-writer".to_owned())
            .spawn(move || write_until_closed(sink, &worker_state))
            .map_err(|err| reader_error(&err))?;
        Ok(Self {
            state,
            max_bytes,
            control_max_bytes,
            #[cfg(unix)]
            wake,
        })
    }

    fn wake_worker(&self) {
        #[cfg(unix)]
        if let Some(wake) = &self.wake {
            wake.wake();
        }
    }

    /// Queue user input to be written to the PTY in strict FIFO order without blocking.
    #[cfg(test)]
    pub(crate) fn write(&self, bytes: &[u8]) -> Result<(), WriteError> {
        self.write_with_interrupt_policy(bytes, true)
    }

    /// Queue user input, treating a single `Ctrl+C` (`0x03`) via control headroom
    /// and cancelling queued/in-flight normal input only when `cancel_pending` is
    /// enabled (primary screen).
    pub(crate) fn write_with_interrupt_policy(
        &self,
        bytes: &[u8],
        cancel_pending: bool,
    ) -> Result<(), WriteError> {
        if bytes == CTRL_C {
            return self.enqueue_interrupt(cancel_pending);
        }
        self.enqueue(bytes, false, false)
    }

    /// Queue an encoded paste, remembering whether bracketed-paste framing was
    /// applied so mid-paste cancellation can emit the closing `ESC[201~` marker.
    pub(crate) fn write_paste(&self, bytes: &[u8], bracketed: bool) -> Result<(), WriteError> {
        self.enqueue(bytes, false, bracketed)
    }

    /// Queue an emulator control reply using its dedicated bounded headroom.
    pub(crate) fn write_reply(&self, bytes: &[u8]) -> Result<(), WriteError> {
        self.enqueue(bytes, true, false)
    }

    /// Mark the writer closed and discard all unsent queued batches while keeping
    /// the shared error state readable for any in-flight I/O failure.
    pub(crate) fn close(&self) {
        if let Ok(mut queue) = self.state.0.lock() {
            queue.pending.clear();
            queue.queued_bytes = 0;
            queue.control_bytes = 0;
            queue.closed = true;
            self.state.1.notify_one();
        }
        self.wake_worker();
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

    fn enqueue_interrupt(&self, cancel_pending: bool) -> Result<(), WriteError> {
        let Ok(mut queue) = self.state.0.lock() else {
            return Err(WriteError::Failed(
                "the session writer lock is unavailable".to_owned(),
            ));
        };
        check_open(&queue)?;
        let next_control = queue.control_bytes.saturating_add(CTRL_C.len());
        let has_pending_ctrl_c = queue
            .pending
            .iter()
            .any(|batch| batch.control && batch.bytes == CTRL_C);
        if next_control > self.control_max_bytes && has_pending_ctrl_c {
            return Err(WriteError::QueueFull);
        }
        if cancel_pending {
            queue.cancel_epoch = queue.cancel_epoch.wrapping_add(1);
            queue.pending.retain(|batch| batch.control);
            queue.queued_bytes = 0;
        }
        let epoch = queue.cancel_epoch;
        queue.control_bytes = next_control;
        let ctrl_c = QueuedBatch {
            bytes: CTRL_C.to_vec(),
            control: true,
            bracketed: false,
            epoch,
        };
        if cancel_pending {
            queue.pending.push_front(ctrl_c);
        } else {
            queue.pending.push_back(ctrl_c);
        }
        self.state.1.notify_one();
        drop(queue);
        self.wake_worker();
        Ok(())
    }

    fn enqueue(&self, bytes: &[u8], control: bool, bracketed: bool) -> Result<(), WriteError> {
        let Ok(mut queue) = self.state.0.lock() else {
            return Err(WriteError::Failed(
                "the session writer lock is unavailable".to_owned(),
            ));
        };
        check_open(&queue)?;
        if bytes.is_empty() {
            return Ok(());
        }
        self.reserve_budget(&mut queue, bytes.len(), control)?;
        let epoch = queue.cancel_epoch;
        queue.pending.push_back(QueuedBatch {
            bytes: bytes.to_vec(),
            control,
            bracketed,
            epoch,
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
            if queue.control_bytes > 0 && next > self.control_max_bytes {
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
}

impl Drop for SessionWriter {
    fn drop(&mut self) {
        self.close();
    }
}

fn check_open(queue: &WriterQueue) -> Result<(), WriteError> {
    if let Some(message) = queue.error.clone() {
        return Err(WriteError::Failed(message));
    }
    if queue.closed {
        return Err(WriteError::Failed("the session has closed".to_owned()));
    }
    Ok(())
}

fn write_until_closed(mut sink: WriterSink, state: &(Mutex<WriterQueue>, Condvar)) {
    while let Some(batch) = pop_next(state) {
        if !write_batch(&mut sink, state, &batch) {
            break;
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CancelReason {
    None,
    Closed,
    Interrupted,
}

enum ChunkStep {
    Wrote(usize),
    Retry,
    Error,
}

fn write_batch(
    sink: &mut WriterSink,
    state: &(Mutex<WriterQueue>, Condvar),
    batch: &QueuedBatch,
) -> bool {
    let mut offset = 0;
    while offset < batch.bytes.len() {
        match cancel_reason(state, batch) {
            CancelReason::Closed => {
                release_bytes(
                    state,
                    batch.bytes.len() - offset,
                    batch.control,
                    batch.epoch,
                );
                return false;
            }
            CancelReason::Interrupted => {
                release_bytes(
                    state,
                    batch.bytes.len() - offset,
                    batch.control,
                    batch.epoch,
                );
                return finish_cancelled_paste(sink, state, batch, offset);
            }
            CancelReason::None => {}
        }
        let end = chunk_end(&batch.bytes, offset);
        match write_chunk(sink, state, batch, &batch.bytes[offset..end]) {
            ChunkStep::Wrote(written) => {
                offset += written;
                release_bytes(state, written, batch.control, batch.epoch);
            }
            ChunkStep::Retry => continue,
            ChunkStep::Error => return false,
        }
    }
    if let Err(error) = flush_sink(sink) {
        record_io_error(state, &error);
        return false;
    }
    true
}

fn write_chunk(
    sink: &mut WriterSink,
    state: &(Mutex<WriterQueue>, Condvar),
    batch: &QueuedBatch,
    slice: &[u8],
) -> ChunkStep {
    match sink {
        WriterSink::Blocking(writer) => match writer.write_all(slice) {
            Ok(()) => ChunkStep::Wrote(slice.len()),
            Err(error) => {
                record_io_error(state, &error);
                ChunkStep::Error
            }
        },
        #[cfg(unix)]
        WriterSink::NonBlocking(unix_writer) => {
            write_nonblocking_chunk(unix_writer, state, batch, slice)
        }
    }
}

#[cfg(unix)]
fn write_nonblocking_chunk(
    unix_writer: &mut UnixPtyWriter,
    state: &(Mutex<WriterQueue>, Condvar),
    batch: &QueuedBatch,
    slice: &[u8],
) -> ChunkStep {
    match unix_writer.try_write(slice) {
        Ok(0) => {
            let error = io::Error::new(io::ErrorKind::WriteZero, "pty write returned zero bytes");
            record_io_error(state, &error);
            ChunkStep::Error
        }
        Ok(written) => ChunkStep::Wrote(written),
        Err(error) if error.kind() == io::ErrorKind::Interrupted => ChunkStep::Retry,
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
            if batch.control && batch.bytes == CTRL_C && unix_writer.signal_foreground_interrupt() {
                return ChunkStep::Wrote(slice.len());
            }
            if let Err(poll_err) = unix_writer.wait_writable_or_wake() {
                record_io_error(state, &poll_err);
                return ChunkStep::Error;
            }
            ChunkStep::Retry
        }
        Err(error) => {
            record_io_error(state, &error);
            ChunkStep::Error
        }
    }
}

fn flush_sink(sink: &mut WriterSink) -> io::Result<()> {
    match sink {
        WriterSink::Blocking(writer) => writer.flush(),
        #[cfg(unix)]
        WriterSink::NonBlocking(unix_writer) => unix_writer.flush(),
    }
}

fn finish_cancelled_paste(
    sink: &mut WriterSink,
    state: &(Mutex<WriterQueue>, Condvar),
    batch: &QueuedBatch,
    offset: usize,
) -> bool {
    let suffix = cancelled_paste_closing_suffix(batch, offset);
    if suffix.is_empty() {
        return true;
    }
    match sink {
        WriterSink::Blocking(writer) => {
            match writer.write_all(suffix).and_then(|()| writer.flush()) {
                Ok(()) => true,
                Err(error) => {
                    record_io_error(state, &error);
                    false
                }
            }
        }
        #[cfg(unix)]
        WriterSink::NonBlocking(unix_writer) => {
            write_nonblocking_suffix(unix_writer, state, suffix)
        }
    }
}

#[cfg(unix)]
fn write_nonblocking_suffix(
    unix_writer: &mut UnixPtyWriter,
    state: &(Mutex<WriterQueue>, Condvar),
    suffix: &[u8],
) -> bool {
    let mut pos = 0;
    while pos < suffix.len() {
        if is_closed(state) {
            return false;
        }
        match unix_writer.try_write(&suffix[pos..]) {
            Ok(0) => {
                let error =
                    io::Error::new(io::ErrorKind::WriteZero, "pty write returned zero bytes");
                record_io_error(state, &error);
                return false;
            }
            Ok(written) => pos += written,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                // In ISIG mode, avoid stalling on a full PTY input buffer so
                // the queued Ctrl+C can immediately deliver SIGINT.
                if unix_writer.isig_ctrl_c_enabled() {
                    return true;
                }
                if let Err(poll_err) = unix_writer.wait_writable_or_wake() {
                    record_io_error(state, &poll_err);
                    return false;
                }
            }
            Err(error) => {
                record_io_error(state, &error);
                return false;
            }
        }
    }
    if let Err(error) = unix_writer.flush() {
        record_io_error(state, &error);
        return false;
    }
    true
}

fn cancelled_paste_closing_suffix(batch: &QueuedBatch, offset: usize) -> &'static [u8] {
    if !batch.bracketed || offset == 0 {
        return &[];
    }
    let end_len = BRACKETED_PASTE_END.len();
    let Some(marker_start) = batch.bytes.len().checked_sub(end_len) else {
        return &[];
    };
    if &batch.bytes[marker_start..] != BRACKETED_PASTE_END {
        return BRACKETED_PASTE_END;
    }
    let already_sent = offset.saturating_sub(marker_start).min(end_len);
    &BRACKETED_PASTE_END[already_sent..]
}

#[cfg(unix)]
fn is_closed(state: &(Mutex<WriterQueue>, Condvar)) -> bool {
    state.0.lock().map_or(true, |queue| queue.closed)
}

fn chunk_end(bytes: &[u8], offset: usize) -> usize {
    let raw_end = (offset + WRITE_CHUNK_BYTES).min(bytes.len());
    if raw_end == bytes.len() {
        return raw_end;
    }
    let mut end = raw_end;
    let floor = raw_end.saturating_sub(MAX_UTF8_BACKUP).max(offset);
    while end > floor && (bytes[end] & UTF8_CONT_MASK) == UTF8_CONT_TAG {
        end -= 1;
    }
    if end == offset { raw_end } else { end }
}

fn cancel_reason(state: &(Mutex<WriterQueue>, Condvar), batch: &QueuedBatch) -> CancelReason {
    let Ok(queue) = state.0.lock() else {
        return CancelReason::Closed;
    };
    if queue.closed {
        CancelReason::Closed
    } else if !batch.control && queue.cancel_epoch != batch.epoch {
        CancelReason::Interrupted
    } else {
        CancelReason::None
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

fn release_bytes(state: &(Mutex<WriterQueue>, Condvar), len: usize, control: bool, epoch: u64) {
    if let Ok(mut queue) = state.0.lock() {
        if control {
            queue.control_bytes = queue.control_bytes.saturating_sub(len);
        } else if queue.cancel_epoch == epoch {
            queue.queued_bytes = queue.queued_bytes.saturating_sub(len);
        }
    }
}

fn record_io_error(state: &(Mutex<WriterQueue>, Condvar), error: &std::io::Error) {
    if let Ok(mut queue) = state.0.lock() {
        queue.pending.clear();
        queue.queued_bytes = 0;
        queue.control_bytes = 0;
        queue.error = Some(error.to_string());
        queue.closed = true;
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::io::{self, Write};
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};

    use super::{SessionWriter, WRITE_CHUNK_BYTES, WriteError};

    pub(crate) fn wait_flag(flag: &(Mutex<bool>, Condvar)) {
        let mut guard = flag.0.lock().unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while !*guard {
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(!remaining.is_zero(), "timed out waiting for writer flag");
            let (next, _) = flag.1.wait_timeout(guard, remaining).unwrap();
            guard = next;
        }
    }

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
    fn idle_writer_accepts_oversized_input_and_oversized_control_reply() {
        let (sink, handles) = BlockingWriter::new();
        let writer = SessionWriter::spawn_with_limits(Box::new(sink), 16, 16).unwrap();

        // Empty normal queue accepts a single write larger than max_bytes.
        writer.write(b"0123456789abcdefghij").unwrap();
        wait_flag(&handles.entered);
        assert_eq!(writer.write(b"x"), Err(WriteError::QueueFull));

        // Empty control queue also accepts a single reply larger than control_max_bytes
        // (for large OSC 52 / OSC 5522 clipboard reads) while keeping further replies bounded.
        let large_reply = b"\x1b]52;c;0123456789abcdef0123456789\x07";
        writer.write_reply(large_reply).unwrap();
        assert_eq!(writer.write_reply(b"y"), Err(WriteError::QueueFull));

        set_flag(&handles.gate);
        let mut expected = b"0123456789abcdefghij".to_vec();
        expected.extend_from_slice(large_reply);
        wait_written(&handles.written, &expected);
        drop(writer);
        wait_flag(&handles.dropped);
    }

    #[test]
    fn closing_writer_discards_pending_batches_and_aborts_in_flight_paste_between_chunks() {
        let (sink, handles) = BlockingWriter::new();
        let writer = SessionWriter::spawn_with_limits(Box::new(sink), 64, 16).unwrap();
        let multi_chunk = vec![b'a'; WRITE_CHUNK_BYTES * 3];

        writer.write(&multi_chunk).unwrap();
        wait_flag(&handles.entered);
        writer.close();
        set_flag(&handles.gate);
        wait_flag(&handles.dropped);

        assert_eq!(
            handles.written.lock().unwrap().len(),
            WRITE_CHUNK_BYTES,
            "close must stop writing remaining chunks after the in-flight chunk finishes"
        );
    }

    #[test]
    fn ctrl_c_cancels_in_flight_paste_and_is_delivered_when_queue_is_full() {
        let (sink, handles) = BlockingWriter::new();
        let writer = SessionWriter::spawn_with_limits(Box::new(sink), 16, 16).unwrap();
        let multi_chunk = vec![b'p'; WRITE_CHUNK_BYTES * 3];

        writer.write(&multi_chunk).unwrap();
        wait_flag(&handles.entered);
        assert_eq!(writer.write(b"x"), Err(WriteError::QueueFull));

        // Ctrl+C must never be dropped by a full paste queue and must abort remaining chunks.
        writer.write(b"\x03").unwrap();
        // Normal input typed after Ctrl+C gets fresh budget without being undercounted when the
        // cancelled chunk finishes.
        writer.write(b"0123456789").unwrap();
        assert_eq!(writer.write(b"1234567"), Err(WriteError::QueueFull));
        set_flag(&handles.gate);
        let mut expected = vec![b'p'; WRITE_CHUNK_BYTES];
        expected.push(0x03);
        expected.extend_from_slice(b"0123456789");
        wait_written(&handles.written, &expected);
        drop(writer);
        wait_flag(&handles.dropped);
    }

    #[test]
    fn bracketed_paste_cancel_preserves_utf8_and_emits_closing_marker_before_ctrl_c() {
        let (sink, handles) = BlockingWriter::new();
        let writer = SessionWriter::spawn_with_limits(Box::new(sink), 16, 16).unwrap();
        let mut paste = b"\x1b[200~".to_vec();
        paste.extend(std::iter::repeat_n(
            b'a',
            WRITE_CHUNK_BYTES - paste.len() - 1,
        ));
        paste.extend_from_slice("🚀".as_bytes());
        paste.extend(std::iter::repeat_n(b'b', WRITE_CHUNK_BYTES * 2));
        paste.extend_from_slice(b"\x1b[201~");

        writer.write_paste(&paste, true).unwrap();
        wait_flag(&handles.entered);
        writer.write_with_interrupt_policy(b"\x03", true).unwrap();
        set_flag(&handles.gate);

        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline
            && !handles.written.lock().unwrap().ends_with(b"\x1b[201~\x03")
        {
            std::thread::sleep(Duration::from_millis(5));
        }
        let written = handles.written.lock().unwrap().clone();
        assert!(
            written.ends_with(b"\x1b[201~\x03"),
            "cancelled bracketed paste must close ESC[201~ before Ctrl+C"
        );
        let text = std::str::from_utf8(&written).expect("chunk cut must preserve valid UTF-8");
        assert!(text.starts_with("\x1b[200~"));
        drop(writer);
        wait_flag(&handles.dropped);
    }

    #[test]
    fn bracketed_paste_cancel_inside_closing_marker_writes_only_unwritten_suffix() {
        let (sink, handles) = BlockingWriter::new();
        let writer = SessionWriter::spawn_with_limits(Box::new(sink), 16, 16).unwrap();
        // Place the 6-byte ESC[201~ marker so chunk 1 ends 3 bytes into it (`\x1b[2`).
        let mut paste = b"\x1b[200~".to_vec();
        paste.extend(std::iter::repeat_n(
            b'a',
            WRITE_CHUNK_BYTES - paste.len() - 3,
        ));
        paste.extend_from_slice(b"\x1b[201~");
        assert_eq!(paste.len(), WRITE_CHUNK_BYTES + 3);

        writer.write_paste(&paste, true).unwrap();
        wait_flag(&handles.entered);
        writer.write_with_interrupt_policy(b"\x03", true).unwrap();
        set_flag(&handles.gate);

        let mut expected = paste;
        expected.push(0x03);
        wait_written(&handles.written, &expected);
        drop(writer);
        wait_flag(&handles.dropped);
    }

    #[test]
    fn alt_screen_ctrl_c_does_not_truncate_paste_and_bypasses_full_queue() {
        let (sink, handles) = BlockingWriter::new();
        let writer = SessionWriter::spawn_with_limits(Box::new(sink), 16, 16).unwrap();
        let paste = vec![b'z'; WRITE_CHUNK_BYTES * 2];

        writer.write_paste(&paste, true).unwrap();
        wait_flag(&handles.entered);
        writer.write_with_interrupt_policy(b"\x03", false).unwrap();
        set_flag(&handles.gate);

        let mut expected = paste;
        expected.push(0x03);
        wait_written(&handles.written, &expected);
        drop(writer);
        wait_flag(&handles.dropped);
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
