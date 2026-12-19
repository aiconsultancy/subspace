//! Per-tab prepared Markdown cache so streaming ticks only re-parse the active tail.

use std::cell::RefCell;
use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash as _, Hasher as _};

use gpui_kit::SharedString;
use subspace_dashboard::rich::prepare_markdown_safe;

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
) -> SharedString {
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

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::HashMap;

    use super::prepare;

    #[test]
    fn markdown_cache_reuses_completed_messages_and_updates_streaming_tail() {
        let cache = RefCell::new(HashMap::new());
        let first = prepare(&cache, "msg-1", "Hello **world**");
        let second = prepare(&cache, "msg-1", "Hello **world**");
        assert_eq!(first, second);
        assert_eq!(cache.borrow().len(), 1);

        let stream_a = prepare(&cache, "msg-2", "Streaming ");
        let stream_b = prepare(&cache, "msg-2", "Streaming more text");
        assert_ne!(stream_a, stream_b);
        assert_eq!(stream_b.as_ref(), "Streaming more text");
        assert_eq!(cache.borrow().len(), 2);
    }
}
