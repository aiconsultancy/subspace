//! Unix non-blocking chunk and cancelled-paste closing suffix writes.

use std::io;
use std::sync::{Condvar, Mutex};

use super::super::unix_pty::UnixPtyWriter;
use super::{CTRL_C, CancelReason, ChunkStep, QueuedBatch, WriterQueue, record_io_error};

pub(super) fn write_nonblocking_chunk(
    unix_writer: &mut UnixPtyWriter,
    state: &(Mutex<WriterQueue>, Condvar),
    batch: &QueuedBatch,
    slice: &[u8],
    reason: CancelReason,
) -> ChunkStep {
    match unix_writer.try_write(slice) {
        Ok(0) => record_write_zero(state),
        Ok(written) => ChunkStep::Wrote(written),
        Err(error) if error.kind() == io::ErrorKind::Interrupted => ChunkStep::Retry,
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
            handle_nonblocking_would_block(unix_writer, state, batch, slice.len(), reason)
        }
        Err(error) => {
            record_io_error(state, &error);
            ChunkStep::Error
        }
    }
}

fn record_write_zero(state: &(Mutex<WriterQueue>, Condvar)) -> ChunkStep {
    let error = io::Error::new(io::ErrorKind::WriteZero, "pty write returned zero bytes");
    record_io_error(state, &error);
    ChunkStep::Error
}

fn handle_nonblocking_would_block(
    unix_writer: &mut UnixPtyWriter,
    state: &(Mutex<WriterQueue>, Condvar),
    batch: &QueuedBatch,
    slice_len: usize,
    reason: CancelReason,
) -> ChunkStep {
    if let Some(step) = try_signal_blocked_write(unix_writer, state, batch, slice_len, reason) {
        return step;
    }
    match unix_writer.wait_writable_or_wake() {
        Ok(()) => ChunkStep::Retry,
        Err(poll_err) => {
            record_io_error(state, &poll_err);
            ChunkStep::Error
        }
    }
}

fn try_signal_blocked_write(
    unix_writer: &UnixPtyWriter,
    state: &(Mutex<WriterQueue>, Condvar),
    batch: &QueuedBatch,
    slice_len: usize,
    reason: CancelReason,
) -> Option<ChunkStep> {
    if reason == CancelReason::FinishUtf8 {
        if has_pending_interrupt(state) && unix_writer.signal_foreground_interrupt() {
            consume_pending_interrupt(state);
            return Some(ChunkStep::Cancelled);
        }
        return None;
    }
    if !batch.control {
        return None;
    }
    if batch.bytes == CTRL_C && unix_writer.signal_foreground_interrupt() {
        return Some(ChunkStep::Wrote(slice_len));
    }
    if has_pending_interrupt(state) && unix_writer.signal_foreground_interrupt() {
        consume_pending_interrupt(state);
        return Some(ChunkStep::Aborted);
    }
    None
}

enum SuffixStep {
    Wrote(usize),
    Retry,
    Requeued,
    Error,
}

pub(super) fn write_nonblocking_suffix(
    unix_writer: &mut UnixPtyWriter,
    state: &(Mutex<WriterQueue>, Condvar),
    suffix: &[u8],
) -> bool {
    let mut pos = 0;
    let mut signalled = false;
    while pos < suffix.len() {
        if is_closed(state) {
            return false;
        }
        match step_nonblocking_suffix(unix_writer, state, &suffix[pos..], &mut signalled) {
            SuffixStep::Wrote(n) => pos += n,
            SuffixStep::Retry => continue,
            SuffixStep::Requeued => return true,
            SuffixStep::Error => return false,
        }
    }
    match unix_writer.flush() {
        Ok(()) => true,
        Err(error) => {
            record_io_error(state, &error);
            false
        }
    }
}

fn step_nonblocking_suffix(
    unix_writer: &mut UnixPtyWriter,
    state: &(Mutex<WriterQueue>, Condvar),
    remaining: &[u8],
    signalled: &mut bool,
) -> SuffixStep {
    match unix_writer.try_write(remaining) {
        Ok(0) => {
            let _ = record_write_zero(state);
            SuffixStep::Error
        }
        Ok(written) => SuffixStep::Wrote(written),
        Err(error) if error.kind() == io::ErrorKind::Interrupted => SuffixStep::Retry,
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
            handle_suffix_would_block(unix_writer, state, remaining, signalled)
        }
        Err(error) => {
            record_io_error(state, &error);
            SuffixStep::Error
        }
    }
}

fn handle_suffix_would_block(
    unix_writer: &mut UnixPtyWriter,
    state: &(Mutex<WriterQueue>, Condvar),
    remaining: &[u8],
    signalled: &mut bool,
) -> SuffixStep {
    if !*signalled && has_pending_interrupt(state) && unix_writer.signal_foreground_interrupt() {
        consume_pending_interrupt(state);
        *signalled = true;
        return SuffixStep::Retry;
    }
    if *signalled {
        // Input buffer stayed full (e.g., NOFLSH); keep the closing marker
        // queued ahead of subsequent input rather than dropping it.
        requeue_closing_suffix(state, remaining);
        return SuffixStep::Requeued;
    }
    match unix_writer.wait_writable_or_wake() {
        Ok(()) => SuffixStep::Retry,
        Err(poll_err) => {
            record_io_error(state, &poll_err);
            SuffixStep::Error
        }
    }
}

fn is_closed(state: &(Mutex<WriterQueue>, Condvar)) -> bool {
    state.0.lock().map_or(true, |queue| queue.closed)
}

fn has_pending_interrupt(state: &(Mutex<WriterQueue>, Condvar)) -> bool {
    state.0.lock().is_ok_and(|queue| {
        queue
            .pending
            .iter()
            .any(|batch| batch.control && batch.bytes == CTRL_C)
    })
}

fn consume_pending_interrupt(state: &(Mutex<WriterQueue>, Condvar)) {
    if let Ok(mut queue) = state.0.lock()
        && let Some(pos) = queue
            .pending
            .iter()
            .position(|batch| batch.control && batch.bytes == CTRL_C)
        && let Some(removed) = queue.pending.remove(pos)
    {
        queue.control_bytes = queue.control_bytes.saturating_sub(removed.bytes.len());
    }
}

fn requeue_closing_suffix(state: &(Mutex<WriterQueue>, Condvar), suffix: &[u8]) {
    if suffix.is_empty() {
        return;
    }
    if let Ok(mut queue) = state.0.lock() {
        if queue.closed {
            return;
        }
        let epoch = queue.cancel_epoch;
        queue.control_bytes = queue.control_bytes.saturating_add(suffix.len());
        queue.pending.push_front(QueuedBatch {
            bytes: suffix.to_vec(),
            control: true,
            bracketed: false,
            epoch,
        });
    }
}
