//! Isolated, bounded worker pool for serving one Web Space's `app://` custom
//! protocol assets off the UI thread.
//!
//! Each view owns its own pool so a stalled folder or network mount on one Web
//! Space cannot exhaust workers for unrelated Spaces, and pending work is
//! bounded so overload fails fast with an explicit HTTP 503 response.

use std::sync::{
    Arc, Mutex,
    mpsc::{self, SyncSender, TrySendError},
};

/// Number of reusable background workers serving `app://` requests per view.
pub(super) const ASSET_WORKERS_PER_VIEW: usize = 4;

/// Maximum queued `app://` requests per view before returning HTTP 503.
pub(super) const MAX_PENDING_ASSETS: usize = 1024;

pub(super) struct AssetPool<T> {
    tx: SyncSender<T>,
}

impl<T: Send + 'static> AssetPool<T> {
    pub(super) fn new(
        workers: usize,
        queue_capacity: usize,
        handler: impl Fn(T) + Send + Sync + 'static,
    ) -> Self {
        let (tx, rx) = mpsc::sync_channel::<T>(queue_capacity.max(1));
        let rx = Arc::new(Mutex::new(rx));
        let handler: Arc<dyn Fn(T) + Send + Sync> = Arc::new(handler);
        (0..workers.max(1)).for_each(|index| spawn_worker(index, &rx, &handler));
        Self { tx }
    }

    pub(super) fn for_view(handler: impl Fn(T) + Send + Sync + 'static) -> Self {
        Self::new(ASSET_WORKERS_PER_VIEW, MAX_PENDING_ASSETS, handler)
    }

    /// Enqueues `item` without blocking; returns `Err(item)` immediately when
    /// the view's queue is full so the caller can emit an overload response.
    pub(super) fn try_dispatch(&self, item: T) -> Result<(), T> {
        self.tx.try_send(item).map_err(|error| match error {
            TrySendError::Full(item) | TrySendError::Disconnected(item) => item,
        })
    }
}

fn spawn_worker<T: Send + 'static>(
    index: usize,
    rx: &Arc<Mutex<mpsc::Receiver<T>>>,
    handler: &Arc<dyn Fn(T) + Send + Sync>,
) {
    let rx = Arc::clone(rx);
    let handler = Arc::clone(handler);
    let _ = std::thread::Builder::new()
        .name(format!("web-space-asset-{index}"))
        .spawn(move || {
            while let Some(item) = rx.lock().ok().and_then(|guard| guard.recv().ok()) {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler(item)));
            }
        });
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Condvar, Mutex, mpsc};
    use std::time::{Duration, Instant};

    use super::AssetPool;

    #[test]
    fn bounded_pool_completes_all_jobs_without_exceeding_worker_limit() {
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let (done_tx, done_rx) = mpsc::channel();
        let active_w = Arc::clone(&active);
        let peak_w = Arc::clone(&peak);
        let pool = AssetPool::new(3, 32, move |index: usize| {
            let current = active_w.fetch_add(1, Ordering::SeqCst) + 1;
            peak_w.fetch_max(current, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(2));
            active_w.fetch_sub(1, Ordering::SeqCst);
            let _ = done_tx.send(index);
        });

        for index in 0..24 {
            pool.try_dispatch(index).expect("within capacity");
        }
        drop(pool);

        let completed: Vec<usize> = done_rx.into_iter().collect();
        assert_eq!(completed.len(), 24);
        assert!(peak.load(Ordering::SeqCst) <= 3);
        assert!(peak.load(Ordering::SeqCst) >= 1);
    }

    #[test]
    fn stalled_view_pool_returns_overload_and_cannot_block_other_views() {
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let entered = Arc::new((Mutex::new(0usize), Condvar::new()));
        let stalled_gate = Arc::clone(&gate);
        let stalled_entered = Arc::clone(&entered);
        let stalled_pool = AssetPool::new(1, 1, move |_id: usize| {
            let mut count = stalled_entered.0.lock().unwrap();
            *count += 1;
            stalled_entered.1.notify_all();
            drop(count);
            let mut open = stalled_gate.0.lock().unwrap();
            while !*open {
                open = stalled_gate.1.wait(open).unwrap();
            }
        });

        stalled_pool.try_dispatch(1).expect("occupies worker");
        let mut count = entered.0.lock().unwrap();
        while *count < 1 {
            count = entered.1.wait(count).unwrap();
        }
        drop(count);
        stalled_pool.try_dispatch(2).expect("fills 1-slot queue");
        assert_eq!(
            stalled_pool.try_dispatch(3),
            Err(3),
            "full view queue must reject immediately with item ownership intact"
        );

        let (fast_tx, fast_rx) = mpsc::channel();
        let healthy_pool = AssetPool::new(1, 4, move |value: usize| {
            let _ = fast_tx.send(value * 2);
        });
        let started = Instant::now();
        healthy_pool.try_dispatch(21).expect("healthy pool accepts");
        assert_eq!(
            fast_rx
                .recv_timeout(Duration::from_secs(1))
                .expect("healthy view must not be blocked by stalled view"),
            42
        );
        assert!(started.elapsed() < Duration::from_secs(1));

        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
    }

    #[test]
    fn worker_survives_panicking_request_handler() {
        let (tx, rx) = mpsc::channel();
        let pool = AssetPool::new(1, 4, move |should_panic: bool| {
            if should_panic {
                panic!("boom");
            }
            let _ = tx.send("recovered");
        });
        pool.try_dispatch(true).unwrap();
        pool.try_dispatch(false).unwrap();
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(2)).unwrap(),
            "recovered"
        );
    }

    #[test]
    fn view_pool_serves_large_asset_burst_without_overload() {
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let worker_gate = Arc::clone(&gate);
        let (tx, rx) = mpsc::channel();
        let pool = AssetPool::for_view(move |index: usize| {
            let mut open = worker_gate.0.lock().unwrap();
            while !*open {
                open = worker_gate.1.wait(open).unwrap();
            }
            drop(open);
            let _ = tx.send(index);
        });
        // Gate all workers so all 256 submissions must be held pending at once
        // (proving queue capacity > 128 rather than relying on worker scheduling).
        for index in 0..256 {
            pool.try_dispatch(index)
                .expect("256 simultaneously pending assets must fit inside the per-view queue");
        }
        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        drop(pool);
        assert_eq!(rx.into_iter().count(), 256);
    }
}
