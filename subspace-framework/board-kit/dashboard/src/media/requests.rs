use std::{collections::HashMap, hash::Hash};

use gpui_kit::Task;

// qual:api — consumed by application Spaces through the Framework facade.
/// In-flight preview tasks. A viewer can use one extra slot beyond the tile limit.
pub struct PreviewRequests<K> {
    tasks: HashMap<K, Task<()>>,
}

// qual:allow(dry, boilerplate) reason: "Deriving Default would impose an unused Default bound on the preview key."
impl<K> Default for PreviewRequests<K> {
    fn default() -> Self {
        Self {
            tasks: HashMap::new(),
        }
    }
}

impl<K: Eq + Hash> PreviewRequests<K> {
    const TILE_REQUESTS: usize = 3;

    /// How many more tiles can start now.
    pub fn remaining(&self) -> usize {
        Self::TILE_REQUESTS.saturating_sub(self.tasks.len())
    }

    pub fn contains_key(&self, key: &K) -> bool {
        self.tasks.contains_key(key)
    }

    pub fn can_start(&self, key: &K, viewer: bool) -> bool {
        self.tasks.len() < Self::TILE_REQUESTS + usize::from(viewer) && !self.contains_key(key)
    }

    /// Spawn and retain a task if its key and capacity are available.
    pub fn start(&mut self, key: K, viewer: bool, spawn: impl FnOnce() -> Task<()>) {
        if self.can_start(&key, viewer) {
            self.tasks.insert(key, spawn());
        }
    }

    pub fn remove(&mut self, key: &K) {
        self.tasks.remove(key);
    }

    /// Drop tasks that the view can no longer use.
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
