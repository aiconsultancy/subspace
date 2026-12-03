use super::session::{Demand, Scope, Session};
use crate::hub::Hub;
use gpui_kit::{App, AppContext as _, Context, RenderImage};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Arc,
};
use subspace_api_client::chat_uploads::Upload;
use subspace_framework::dashboard::images::{DecodeLimits, decode_thumbnail};

const CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(60);
// Together these limits bound the decoded thumbnail cache to 64 MiB of BGRA.
const THUMBNAIL_EDGE: u32 = 512;
const MAX_CARDS: usize = 64;

#[derive(Clone)]
pub(crate) enum Card {
    Loading,
    Ready(Arc<Upload>, Option<Arc<RenderImage>>),
    Expired,
    /// Deleted or never there: unavailable for good.
    Missing,
    /// Couldn't load now (network, sign-in): opening it tries again.
    Failed,
}
impl Card {
    fn image(&self) -> Option<&Arc<RenderImage>> {
        match self {
            Self::Ready(_, image) => image.as_ref(),
            _ => None,
        }
    }

    fn into_image(self) -> Option<Arc<RenderImage>> {
        match self {
            Self::Ready(_, image) => image,
            _ => None,
        }
    }
}

/// A RenderImage outlives its CPU cache entry in GPUI's sprite atlas.
fn retire(image: Arc<RenderImage>, cx: &mut App) {
    // Demand may be called inside a window update. Retire after that window
    // returns to App so its atlas is included too.
    cx.defer(move |cx| cx.drop_image(image, None));
}

#[derive(Default)]
pub(crate) struct References {
    pub(crate) session: Session,
    pub(crate) demand: Demand,
    cards: HashMap<String, Card>,
    order: VecDeque<String>,
    queue: VecDeque<String>,
    busy: usize,
    pending: HashSet<String>,
    checked: HashMap<String, std::time::Instant>,
}
impl References {
    /// A card as if it had loaded, for tests.
    #[cfg(test)]
    pub(crate) fn test_insert(&mut self, key: String, card: Card, cx: &mut App) {
        self.insert(key, card, cx);
    }
    pub(crate) fn has_cards(&self) -> bool {
        !self.cards.is_empty()
    }
    pub(crate) fn get(&self, key: &str) -> Option<&Card> {
        self.session.scope()?;
        self.cards.get(key)
    }
    pub(crate) fn clear(&mut self, cx: &mut App) {
        for (_, card) in self.cards.drain() {
            if let Some(image) = card.into_image() {
                retire(image, cx);
            }
        }
        self.order.clear();
        self.queue.clear();
        self.checked.clear();
        self.pending.clear();
    }
    fn insert(&mut self, key: String, card: Card, cx: &mut App) {
        self.checked.insert(key.clone(), std::time::Instant::now());
        let next_image = card.image().cloned();
        if let Some(image) = self.cards.insert(key, card).and_then(Card::into_image)
            && !next_image
                .as_ref()
                .is_some_and(|next| Arc::ptr_eq(next, &image))
        {
            retire(image, cx);
        }
    }
}
pub(crate) fn want(hub: &mut Hub, keys: Vec<String>, cx: &mut Context<Hub>) {
    hub.uploads.demand.activate();
    if hub.uploads.session.scope().is_none() {
        return;
    }
    for key in keys {
        if hub.uploads.pending.contains(&key)
            || hub
                .uploads
                .checked
                .get(&key)
                .is_some_and(|at| at.elapsed() < CACHE_TTL)
        {
            continue;
        }
        hub.uploads.order.retain(|old| old != &key);
        while !hub.uploads.cards.contains_key(&key) && hub.uploads.cards.len() >= MAX_CARDS {
            if let Some(old) = hub.uploads.order.pop_front() {
                if let Some(Card::Ready(_, Some(image))) = hub.uploads.cards.remove(&old) {
                    retire(image, cx);
                }
                hub.uploads.checked.remove(&old);
                if let Some(queued) = hub.uploads.queue.iter().position(|key| key == &old) {
                    hub.uploads.queue.remove(queued);
                    hub.uploads.pending.remove(&old);
                }
            } else {
                break;
            }
        }
        hub.uploads
            .cards
            .entry(key.clone())
            .or_insert(Card::Loading);
        hub.uploads.pending.insert(key.clone());
        hub.uploads.order.push_back(key.clone());
        hub.uploads.queue.push_back(key);
    }
    start(hub, cx);
}
fn start(hub: &mut Hub, cx: &mut Context<Hub>) {
    let Some(scope) = hub.uploads.session.scope() else {
        return;
    };
    while hub.uploads.busy < 2 {
        let Some(key) = hub.uploads.queue.pop_front() else {
            break;
        };
        hub.uploads.busy += 1;
        let scope = scope.clone();
        let previous = hub.uploads.cards.get(&key).cloned();
        cx.spawn(async move |this, cx| {
            let requested = key.clone();
            let read_scope = scope.clone();
            let card = cx
                .background_spawn(async move { load(&requested, &read_scope, previous) })
                .await;
            let _ = this.update(cx, |hub, cx| {
                hub.uploads.busy = hub.uploads.busy.saturating_sub(1);
                if hub.uploads.session.matches(&scope) {
                    hub.uploads.pending.remove(&key);
                    if hub.uploads.cards.contains_key(&key) {
                        hub.uploads.insert(key, card, cx);
                    }
                }
                start(hub, cx);
                cx.notify();
            });
        })
        .detach();
    }
}
fn load(key: &str, scope: &Scope, previous: Option<Card>) -> Card {
    let Ok(client) = scope.client() else {
        return Card::Failed;
    };
    let Ok(card) = client.resolve_chat_upload(key) else {
        return Card::Failed;
    };
    if card.status == "expired" {
        return Card::Expired;
    }
    let Some(meta) = card.upload else {
        return Card::Missing;
    };
    let held = match previous {
        Some(Card::Ready(old, image)) if old.id == meta.id && old.sha256 == meta.sha256 => image,
        _ => None,
    };
    let image = if held.is_some() {
        held
    } else if meta.content_type.starts_with("image/") {
        client.chat_upload_bytes(&meta).ok().and_then(|bytes| {
            decode_thumbnail(&bytes, &meta.content_type, limits(), THUMBNAIL_EDGE).ok()
        })
    } else {
        None
    };
    if scope.client().is_err() {
        return Card::Failed;
    }
    Card::Ready(Arc::new(meta), image)
}
pub(crate) fn limits() -> DecodeLimits {
    DecodeLimits {
        encoded_bytes: subspace_api_client::chat_uploads::MAX_BYTES,
        dimension: 4096,
        pixels: 16_777_216,
    }
}
