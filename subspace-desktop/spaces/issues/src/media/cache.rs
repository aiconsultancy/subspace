use std::{
    cell::Cell,
    collections::{HashMap, VecDeque},
    hash::Hash,
};

struct Entry<T> {
    issue: String,
    value: T,
    bytes: usize,
    used: Cell<u64>,
}

pub(super) struct Cache<K, T> {
    entries: HashMap<K, Entry<T>>,
    issues: VecDeque<String>,
    clock: Cell<u64>,
    limit: usize,
    bytes: usize,
    placeholder: T,
}

impl<K: Clone + Eq + Hash, T: Clone> Cache<K, T> {
    pub fn new(limit: usize, placeholder: T) -> Self {
        Self {
            entries: HashMap::new(),
            issues: VecDeque::new(),
            clock: Cell::new(0),
            limit,
            bytes: 0,
            placeholder,
        }
    }
    pub fn open(&mut self, issue: &str) -> Vec<T> {
        self.issues.retain(|old| old != issue);
        self.issues.push_back(issue.into());
        while self.issues.len() > 2 {
            self.issues.pop_front();
        }
        let mut dropped = Vec::new();
        let issues = &self.issues;
        self.entries.retain(|_, entry| {
            let keep = issues.contains(&entry.issue);
            if !keep {
                dropped.push(std::mem::replace(
                    &mut entry.value,
                    self.placeholder.clone(),
                ));
            }
            keep
        });
        self.recount();
        dropped
    }
    pub fn peek(&self, key: &K) -> Option<&T> {
        self.entries.get(key).map(|entry| &entry.value)
    }
    pub fn get(&self, key: &K) -> Option<&T> {
        let entry = self.entries.get(key)?;
        self.clock.set(self.clock.get().wrapping_add(1));
        entry.used.set(self.clock.get());
        Some(&entry.value)
    }
    pub fn insert(
        &mut self,
        key: &K,
        issue: &str,
        (value, bytes): (T, usize),
        keep: Option<&K>,
    ) -> Vec<T> {
        let mut dropped = Vec::new();
        if let Some(previous) = self.store(key, issue, value, bytes) {
            dropped.push(previous);
        }
        self.recount();
        self.evict(keep, &mut dropped);
        dropped
    }
    fn store(&mut self, key: &K, issue: &str, value: T, bytes: usize) -> Option<T> {
        self.clock.set(self.clock.get().wrapping_add(1));
        self.entries
            .insert(
                key.clone(),
                Entry {
                    issue: issue.into(),
                    value,
                    bytes,
                    used: Cell::new(self.clock.get()),
                },
            )
            .map(|entry| entry.value)
    }
    fn evict(&mut self, keep: Option<&K>, dropped: &mut Vec<T>) {
        while self.bytes > self.limit {
            let Some((_, entry)) = self
                .entries
                .iter_mut()
                .filter(|(_, entry)| entry.bytes > 0)
                .min_by_key(|(key, entry)| (keep == Some(*key), entry.used.get()))
            else {
                break;
            };
            self.bytes -= std::mem::take(&mut entry.bytes);
            dropped.push(std::mem::replace(
                &mut entry.value,
                self.placeholder.clone(),
            ));
        }
    }
    pub fn remove(&mut self, key: &K) -> Option<T> {
        let removed = self.entries.remove(key).map(|entry| entry.value);
        self.recount();
        removed
    }
    pub fn clear(&mut self) -> Vec<T> {
        let dropped = self.entries.drain().map(|(_, entry)| entry.value).collect();
        self.issues.clear();
        self.bytes = 0;
        dropped
    }
    pub fn retain(&mut self, mut keep: impl FnMut(&K, &str, &T) -> bool) -> Vec<T> {
        let mut dropped = Vec::new();
        let placeholder = &self.placeholder;
        self.entries.retain(|key, entry| {
            let kept = keep(key, &entry.issue, &entry.value);
            if !kept {
                dropped.push(std::mem::replace(&mut entry.value, placeholder.clone()));
            }
            kept
        });
        self.recount();
        dropped
    }
    #[cfg(test)]
    pub fn bytes(&self) -> usize {
        self.bytes
    }
    fn recount(&mut self) {
        self.bytes = self.entries.values().map(|entry| entry.bytes).sum();
    }
}

#[cfg(test)]
mod tests {
    use super::Cache;
    #[test]
    fn retains_two_issues_and_evicts_least_recently_used_within_budget() {
        let mut cache = Cache::new(12, 0);
        assert!(cache.open("A").is_empty());
        assert!(cache.insert(&"a", "A", (1, 8), None).is_empty());
        assert!(cache.open("B").is_empty());
        assert!(cache.insert(&"b", "B", (2, 4), None).is_empty());
        assert_eq!(cache.get(&"a"), Some(&1));
        assert_eq!(cache.insert(&"c", "B", (3, 4), None), vec![2]);
        assert_eq!(cache.get(&"b"), Some(&0));
        assert_eq!(cache.get(&"a"), Some(&1));
        assert_eq!(cache.open("C"), vec![1]);
        assert_eq!(cache.get(&"a"), None);
        assert_eq!(cache.get(&"c"), Some(&3));
        assert_eq!(cache.insert(&"c", "B", (4, 4), None), vec![3]);
        assert_eq!(cache.remove(&"b"), Some(0));
        let mut cleared = cache.clear();
        cleared.sort();
        assert_eq!(cleared, vec![4]);
        assert_eq!(cache.get(&"c"), None);
        assert_eq!(cache.bytes(), 0);
    }
}
