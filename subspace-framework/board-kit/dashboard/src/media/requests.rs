use std::{collections::HashMap, future::Future, hash::Hash, sync::Arc};

use gpui_kit::{AppContext as _, Context, Task};

// qual:api — consumed by application Spaces through the Framework facade.
/// In-flight preview tasks. A viewer can use one extra slot beyond the tile limit.
pub struct PreviewRequests<K> {
    tasks: HashMap<K, Request>,
    worker_slots: Arc<()>,
}

enum Request {
    Task { _task: Task<()> },
    Worker { _active: Arc<()> },
}

impl<K> Default for PreviewRequests<K> {
    fn default() -> Self {
        Self {
            tasks: HashMap::new(),
            worker_slots: Arc::new(()),
        }
    }
}

impl<K: Eq + Hash> PreviewRequests<K> {
    const TILE_REQUESTS: usize = 3;

    /// How many more tiles can start now.
    pub fn remaining(&self) -> usize {
        Self::TILE_REQUESTS.saturating_sub(self.slots_in_use())
    }

    pub fn contains_key(&self, key: &K) -> bool {
        self.tasks.contains_key(key)
    }

    pub fn can_start(&self, key: &K, viewer: bool) -> bool {
        self.slots_in_use() < Self::TILE_REQUESTS + usize::from(viewer) && !self.contains_key(key)
    }

    fn slots_in_use(&self) -> usize {
        // Each worker holds one reference until it finishes. The tracker holds one.
        let workers = Arc::strong_count(&self.worker_slots) - 1;
        let tasks = self
            .tasks
            .values()
            .filter(|request| matches!(request, Request::Task { .. }))
            .count();
        workers + tasks
    }

    /// Spawn and retain a task if its key and capacity are available.
    pub fn start(&mut self, key: K, viewer: bool, spawn: impl FnOnce() -> Task<()>) {
        if self.can_start(&key, viewer) {
            self.tasks.insert(key, Request::Task { _task: spawn() });
        }
    }

    // qual:api — consumed by application Spaces through the Framework facade.
    /// Run a tile preview with a slot owned by the worker through fetch and decode.
    /// Retiring the key skips queued work and discards a running worker's reply.
    /// Completion still wakes the view so it can fill the released slot.
    pub fn start_worker<M: 'static, R: Send + 'static>(
        &mut self,
        key: K,
        work: impl Future<Output = R> + Send + 'static,
        done: impl FnOnce(&mut M, Option<R>, &mut Context<M>) + 'static,
        cx: &Context<M>,
    ) {
        if !self.can_start(&key, false) {
            return;
        }
        let active = Arc::new(());
        let reply = Arc::downgrade(&active);
        self.tasks.insert(key, Request::Worker { _active: active });
        let permit = self.worker_slots.clone();
        let queued = reply.clone();
        let worker = cx.background_spawn(async move {
            let result = if queued.strong_count() > 0 {
                Some(work.await)
            } else {
                None
            };
            drop(permit);
            result
        });
        cx.spawn(async move |owner, cx| {
            let result = worker.await;
            _ = owner.update(cx, |owner, cx| {
                done(owner, result.filter(|_| reply.strong_count() > 0), cx);
            });
        })
        .detach();
    }

    pub fn remove(&mut self, key: &K) {
        self.tasks.remove(key);
    }

    /// Retire requests that the view can no longer use.
    pub fn retain(&mut self, mut keep: impl FnMut(&K) -> bool) {
        self.tasks.retain(|key, _| keep(key));
    }

    pub fn keys(&self) -> impl Iterator<Item = &K> {
        self.tasks.keys()
    }

    pub fn clear(&mut self) {
        self.tasks.clear();
    }
}
