//! Shared, account-scoped reads for the cards and their hover previews.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use gpui_kit::{App, AppContext as _, Context, Entity, Global};
use markdown::{ParseOptions, mdast::Node};

use super::DocumentLink;
use crate::documents::{DocumentContent, DocumentTarget};
use crate::{Client, signed_in_generation};

const MAX_ENTRIES: usize = 256;
const MAX_READS: usize = 6;
const FRESH_FOR: Duration = Duration::from_secs(30);
const EXCERPT_CHARS: usize = 240;

struct Shared(Entity<Cache>);
impl Global for Shared {}

pub(super) fn shared(cx: &mut App) -> Entity<Cache> {
    if let Some(shared) = cx.try_global::<Shared>() {
        return shared.0.clone();
    }
    let cache = cx.new(|_| Cache::default());
    cx.set_global(Shared(cache.clone()));
    cache
}

#[derive(Default)]
pub(super) struct Cache {
    scope: Option<u64>,
    active: usize,
    entries: HashMap<DocumentLink, Entry>,
}

struct Entry {
    // None while reading. Once complete, record the completion time even
    // when unavailable so a render cannot start an immediate retry loop.
    finished: Option<Instant>,
    preview: Option<Preview>,
}

pub(super) struct Preview {
    title: String,
    excerpt: String,
}

pub(super) enum View<'a> {
    Loading,
    Unavailable,
    Ready(&'a Preview),
}

impl View<'_> {
    pub(super) fn title(&self) -> String {
        match self {
            Self::Ready(preview) => preview.title.clone(),
            Self::Loading => "Loading document…".into(),
            Self::Unavailable => "Preview unavailable".into(),
        }
    }

    pub(super) fn excerpt(&self) -> String {
        match self {
            Self::Ready(preview) => preview.excerpt.clone(),
            _ => String::new(),
        }
    }
}

impl Cache {
    pub(super) fn get(&self, link: &DocumentLink) -> View<'_> {
        if self.scope != signed_in_generation() {
            return View::Loading;
        }
        match self.entries.get(link) {
            Some(Entry {
                preview: Some(preview),
                ..
            }) => View::Ready(preview),
            Some(Entry {
                finished: Some(_), ..
            }) => View::Unavailable,
            _ => View::Loading,
        }
    }

    pub(super) fn request(&mut self, link: DocumentLink, cx: &mut Context<Self>) {
        let scope = signed_in_generation();
        if self.scope != scope {
            self.entries.clear();
            self.scope = scope;
        }
        if self.active >= MAX_READS
            || self
                .entries
                .get(&link)
                .is_some_and(|entry| entry.finished.is_none_or(|when| when.elapsed() < FRESH_FOR))
        {
            return;
        }
        if !self.entries.contains_key(&link) && self.entries.len() >= MAX_ENTRIES {
            // Only evict expired entries. A very long issue can contain more
            // visible cards than the cache can hold. Evicting a fresh entry
            // here would send those cards into a continuous read loop.
            self.entries
                .retain(|_, entry| entry.finished.is_none_or(|when| when.elapsed() < FRESH_FOR));
            if self.entries.len() >= MAX_ENTRIES {
                return;
            }
        }
        self.entries
            .entry(link.clone())
            .or_insert(Entry {
                finished: None,
                preview: None,
            })
            .finished = None;
        self.active += 1;
        let target = DocumentTarget::Reference(link.clone());
        let read = cx.background_spawn(async move {
            let document = Client::new()?.read_document(&target)?;
            Ok::<_, crate::Error>(Preview::from(document))
        });
        cx.spawn(async move |owner, cx| {
            let preview = read.await.ok();
            _ = owner.update(cx, |cache, cx| {
                cache.active -= 1;
                if cache.scope == scope && signed_in_generation() == scope {
                    cache.entries.insert(
                        link,
                        Entry {
                            finished: Some(Instant::now()),
                            preview,
                        },
                    );
                }
                cx.notify();
            });
        })
        .detach();
    }
}

impl From<DocumentContent> for Preview {
    fn from(document: DocumentContent) -> Self {
        Self {
            title: document.title,
            excerpt: excerpt(&document.content),
        }
    }
}

fn excerpt(body: &str) -> String {
    let Ok(Node::Root(root)) = markdown::to_mdast(body, &ParseOptions::gfm()) else {
        return String::new();
    };
    let paragraph = root
        .children
        .iter()
        .filter(|node| matches!(node, Node::Paragraph(_)))
        .map(ToString::to_string)
        .find(|text| !text.trim().is_empty())
        .unwrap_or_default();
    let summary = paragraph.split_whitespace().collect::<Vec<_>>().join(" ");
    let Some((end, _)) = summary.char_indices().nth(EXCERPT_CHARS) else {
        return summary;
    };
    let prefix = &summary[..end];
    format!(
        "{}…",
        prefix.rsplit_once(' ').map_or(prefix, |(whole, _)| whole)
    )
}

#[cfg(test)]
mod tests {
    use super::excerpt;

    #[test]
    fn preview_uses_plain_text_from_the_first_summary_paragraph() {
        let text = "# Reader\n\nStart with **setup** and the [guide](https://example.com).\n\nOther details.";
        assert_eq!(excerpt(text), "Start with setup and the guide.");
        assert_eq!(excerpt("# No summary\n\n- Step one"), "");
    }

    #[test]
    fn long_summaries_end_at_a_word_boundary() {
        let summary = excerpt(&"café ".repeat(100));
        assert!(summary.ends_with("café…"));
        assert!(summary.chars().count() <= super::EXCERPT_CHARS + 1);
    }
}
