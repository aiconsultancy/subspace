//! Bounded worker pool for serving `app://` custom protocol assets off the UI thread.

use std::sync::{
    Arc, Mutex, OnceLock,
    mpsc::{self, Sender},
};

type Job = Box<dyn FnOnce() + Send + 'static>;

/// Number of reusable background workers serving `app://` asset requests.
const ASSET_POOL_WORKERS: usize = 4;

struct AssetPool {
    tx: Sender<Job>,
}

impl AssetPool {
    fn new(workers: usize) -> Self {
        let (tx, rx) = mpsc::channel::<Job>();
        let rx = Arc::new(Mutex::new(rx));
        (0..workers.max(1)).for_each(|index| spawn_worker(index, &rx));
        Self { tx }
    }

    fn dispatch(&self, job: impl FnOnce() + Send + 'static) {
        let _ = self.tx.send(Box::new(job));
    }
}

fn spawn_worker(index: usize, rx: &Arc<Mutex<mpsc::Receiver<Job>>>) {
    let rx = Arc::clone(rx);
    let _ = std::thread::Builder::new()
        .name(format!("web-space-asset-{index}"))
        .spawn(move || {
            while let Some(job) = rx.lock().ok().and_then(|guard| guard.recv().ok()) {
                job();
            }
        });
}

fn shared_pool() -> &'static AssetPool {
    static POOL: OnceLock<AssetPool> = OnceLock::new();
    POOL.get_or_init(|| AssetPool::new(ASSET_POOL_WORKERS))
}

/// Runs `job` on the shared bounded `app://` asset worker pool.
pub(super) fn dispatch(job: impl FnOnce() + Send + 'static) {
    shared_pool().dispatch(job);
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;

    use super::AssetPool;

    #[test]
    fn bounded_pool_completes_all_jobs_without_exceeding_worker_limit() {
        let pool = AssetPool::new(3);
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let (done_tx, done_rx) = mpsc::channel();

        for index in 0..24 {
            let active = Arc::clone(&active);
            let peak = Arc::clone(&peak);
            let done_tx = done_tx.clone();
            pool.dispatch(move || {
                let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(current, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(2));
                active.fetch_sub(1, Ordering::SeqCst);
                let _ = done_tx.send(index);
            });
        }
        drop(done_tx);

        let completed: Vec<usize> = done_rx.into_iter().collect();
        assert_eq!(completed.len(), 24);
        assert!(peak.load(Ordering::SeqCst) <= 3);
        assert!(peak.load(Ordering::SeqCst) >= 1);
    }
}
