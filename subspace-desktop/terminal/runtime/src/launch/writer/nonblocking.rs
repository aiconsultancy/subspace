//! Unix non-blocking chunk and cancelled-paste closing suffix writes.

use std::io;
use std::sync::{Condvar, Mutex};

use super::super::unix_pty::{InterruptOutcome, UnixPtyWriter};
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
        return try_signal_finish_utf8(unix_writer, state);
    }
    if !batch.control {
        return None;
    }
    if batch.bytes == CTRL_C {
        return match unix_writer.signal_foreground_interrupt() {
            InterruptOutcome::NotSent => None,
            InterruptOutcome::SentAndFlushed | InterruptOutcome::SentNoFlush => {
                Some(ChunkStep::Wrote(slice_len))
            }
        };
    }
    if !has_pending_interrupt(state) {
        return None;
    }
    match unix_writer.signal_foreground_interrupt() {
        InterruptOutcome::NotSent => None,
        InterruptOutcome::SentAndFlushed => {
            consume_pending_interrupt(state);
            Some(ChunkStep::Aborted)
        }
        InterruptOutcome::SentNoFlush => {
            consume_pending_interrupt(state);
            // Keep bracketed-paste closing markers pending when NOFLSH leaves
            // the reader's paste state active across repeated interrupts.
            Some(if batch.closing_marker {
                ChunkStep::Retry
            } else {
                ChunkStep::Aborted
            })
        }
    }
}

fn try_signal_finish_utf8(
    unix_writer: &UnixPtyWriter,
    state: &(Mutex<WriterQueue>, Condvar),
) -> Option<ChunkStep> {
    if !has_pending_interrupt(state) {
        return None;
    }
    match unix_writer.signal_foreground_interrupt() {
        InterruptOutcome::NotSent => None,
        InterruptOutcome::SentAndFlushed => {
            consume_pending_interrupt(state);
            Some(ChunkStep::Aborted)
        }
        InterruptOutcome::SentNoFlush => {
            consume_pending_interrupt(state);
            Some(ChunkStep::Cancelled)
        }
    }
}

enum SuffixStep {
    Wrote(usize),
    Retry,
    Done,
    Error,
}

pub(super) fn write_nonblocking_suffix(
    unix_writer: &mut UnixPtyWriter,
    state: &(Mutex<WriterQueue>, Condvar),
    suffix: &[u8],
) -> bool {
    let mut pos = 0;
    while pos < suffix.len() {
        if is_closed(state) {
            return false;
        }
        match step_nonblocking_suffix(unix_writer, state, &suffix[pos..]) {
            SuffixStep::Wrote(n) => pos += n,
            SuffixStep::Retry => continue,
            SuffixStep::Done => return true,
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
) -> SuffixStep {
    match unix_writer.try_write(remaining) {
        Ok(0) => {
            let _ = record_write_zero(state);
            SuffixStep::Error
        }
        Ok(written) => SuffixStep::Wrote(written),
        Err(error) if error.kind() == io::ErrorKind::Interrupted => SuffixStep::Retry,
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
            handle_suffix_would_block(unix_writer, state, remaining)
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
) -> SuffixStep {
    if has_pending_interrupt(state) {
        match unix_writer.signal_foreground_interrupt() {
            InterruptOutcome::NotSent => (),
            InterruptOutcome::SentAndFlushed => {
                // Kernel-equivalent input flush discarded the unread paste; do not
                // leave a stray closing marker behind for the next reader.
                consume_pending_interrupt(state);
                return SuffixStep::Done;
            }
            InterruptOutcome::SentNoFlush => {
                // NOFLSH preserved unread input; keep the closing marker queued
                // ahead of subsequent input and protected from future interrupts.
                consume_pending_interrupt(state);
                requeue_closing_suffix(state, remaining);
                return SuffixStep::Done;
            }
        }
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
            closing_marker: true,
            epoch,
        });
    }
}
