//! Per-tab prepared Markdown cache so streaming ticks only re-parse the active tail.

use std::cell::RefCell;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash as _, Hasher as _};

use subspace_agent::TranscriptEntry;
use subspace_dashboard::rich::{PreparedMarkdown, prepare_markdown_safe};

use super::tabs::CachedMarkdown;

fn content_hash(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

pub(super) fn prepare(
    cache: &RefCell<HashMap<String, CachedMarkdown>>,
    key: &str,
    text: &str,
) -> PreparedMarkdown {
    let len = text.len();
    let hash = content_hash(text);
    if let Some(entry) = cache.borrow().get(key)
        && entry.len == len
        && entry.hash == hash
    {
        return entry.prepared.clone();
    }
    let prepared = prepare_markdown_safe(text);
    cache.borrow_mut().insert(
        key.to_owned(),
        CachedMarkdown {
            len,
            hash,
            prepared: prepared.clone(),
        },
    );
    prepared
}

pub(super) fn prune(cache: &RefCell<HashMap<String, CachedMarkdown>>, entries: &[TranscriptEntry]) {
    let mut cache = cache.borrow_mut();
    if cache.is_empty() {
        return;
    }
    let live: HashSet<&str> = entries.iter().map(|entry| entry.id.as_str()).collect();
    cache.retain(|key, _| live.contains(key.as_str()));
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::HashMap;

    use subspace_agent::{Entry, TranscriptEntry};

    use super::{prepare, prune};

    #[test]
    fn markdown_cache_reuses_completed_messages_and_updates_streaming_tail() {
        let cache = RefCell::new(HashMap::new());
        let first = prepare(&cache, "msg-1", "Hello **world**");
        let second = prepare(&cache, "msg-1", "Hello **world**");
        assert_eq!(first, second);
        assert_eq!(cache.borrow().len(), 1);

        let stream_a = prepare(&cache, "stream-1", "Streaming ");
        let stream_b = prepare(&cache, "stream-1", "Streaming more text");
        assert_ne!(stream_a, stream_b);
        assert_eq!(stream_b.as_str(), "Streaming more text");
        assert_eq!(cache.borrow().len(), 2);

        let entries = vec![TranscriptEntry {
            id: "msg-1".into(),
            entry: Entry::Assistant("Hello **world**".into()),
        }];
        prune(&cache, &entries);
        assert_eq!(cache.borrow().len(), 1);
        assert!(cache.borrow().contains_key("msg-1"));
        assert!(!cache.borrow().contains_key("stream-1"));
    }
}
