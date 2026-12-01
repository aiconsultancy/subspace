//! One bounded diagnostic queue and one coalescing task per running draft.
//!
//! Reset precedes every append in the same worker. Stopping invalidates both
//! pending operations and deliberately discards the unflushed bounded batch;
//! diagnostics are best-effort and are never carried into another run.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use gpui_kit::{Context, Task};

use crate::TsxSpaces;
use crate::drafts::Draft;
use crate::toolchain::log_tail;

const FLUSH_INTERVAL: Duration = Duration::from_millis(250);
const QUEUED_BYTES: usize = 32 * 1024;
const ENTRY_BYTES: usize = QUEUED_BYTES - 1;

#[derive(Default)]
struct Pending(String);

impl Pending {
    fn push(&mut self, text: &str) {
        let text = log_tail(text, ENTRY_BYTES).trim_end();
        let keep = ENTRY_BYTES.saturating_sub(text.len());
        let start = self.0.len() - log_tail(&self.0, keep).len();
        drop(self.0.drain(..start));
        self.0.push_str(text);
        self.0.push('\n');
    }

    fn take(&mut self) -> String {
        std::mem::take(&mut self.0)
    }
}

pub(super) struct Writer {
    active: Arc<AtomicBool>,
    pending: Rc<RefCell<Pending>>,
    _task: Task<()>,
}

impl Writer {
    pub(super) fn new(draft: Draft, cx: &mut Context<TsxSpaces>) -> Self {
        let pending = Rc::new(RefCell::new(Pending::default()));
        let active = Arc::new(AtomicBool::new(true));
        let queue = pending.clone();
        let running = active.clone();
        let task = cx.spawn(async move |_, cx| {
            let initial = draft.clone();
            let active = running.clone();
            let initialized = cx
                .background_executor()
                .spawn(async move { crate::toolchain::reset_runtime_if_active(&initial, &active) })
                .await;
            if !initialized {
                running.store(false, Ordering::Release);
                return;
            }
            while running.load(Ordering::Acquire) {
                cx.background_executor().timer(FLUSH_INTERVAL).await;
                let text = queue.borrow_mut().take();
                if text.is_empty() || !running.load(Ordering::Acquire) {
                    continue;
                }
                let draft = draft.clone();
                let active = running.clone();
                // Await each batch: at most one disk write plus one bounded
                // pending buffer, regardless of how many errors arrive.
                cx.background_executor()
                    .spawn(async move {
                        crate::toolchain::append_runtime_if_active(&draft, &text, &active);
                    })
                    .await;
            }
        });
        Self {
            active,
            pending,
            _task: task,
        }
    }

    pub(super) fn callback(&self) -> Rc<dyn Fn(&str)> {
        callback(self.pending.clone(), self.active.clone())
    }
}

fn callback(pending: Rc<RefCell<Pending>>, active: Arc<AtomicBool>) -> Rc<dyn Fn(&str)> {
    Rc::new(move |text| {
        if active.load(Ordering::Acquire) {
            pending.borrow_mut().push(text);
        }
    })
}

impl Drop for Writer {
    fn drop(&mut self) {
        self.active.store(false, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::{Pending, QUEUED_BYTES, callback};
    use std::cell::RefCell;
    use std::rc::Rc;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn diagnostic_bursts_are_coalesced_and_byte_bounded() {
        let mut pending = Pending::default();
        for _ in 0..100 {
            pending.push(&"界".repeat(QUEUED_BYTES));
            assert!(pending.0.len() <= QUEUED_BYTES);
        }
        pending.push("newest diagnostic");
        let batch = pending.take();
        assert!(batch.ends_with("newest diagnostic\n"));
        assert!(batch.len() <= QUEUED_BYTES);
        assert!(pending.take().is_empty());
    }

    #[test]
    fn a_stopped_runs_error_callback_cannot_add_more_queued_entries() {
        let pending = Rc::new(RefCell::new(Pending::default()));
        let active = Arc::new(AtomicBool::new(true));
        let on_error = callback(pending.clone(), active.clone());
        on_error("before stop");
        active.store(false, Ordering::Release);
        on_error("after stop");
        assert_eq!(pending.borrow_mut().take(), "before stop\n");
    }
}
