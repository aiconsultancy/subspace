//! Bound preloads and deduplicate concurrent reads within the current account.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::reference_cards::DecisionCard;
use subspace_api_client::{Client, Error};

use super::read_preview;
use crate::hub::Hub;

const REFRESH_INTERVAL: Duration = Duration::from_secs(30);
const MAX_CARDS: usize = 256;
const CONCURRENCY: usize = 6;

#[derive(Default)]
pub(super) struct Cards {
    held: HashMap<String, Card>,
    /// What the rows of this frame show, to be asked for together.
    wanted: Vec<String>,
}

struct Card {
    requested: Instant,
    pending: bool,
    preview: Option<DecisionCard>,
}

pub(super) enum State<'a> {
    Loaded(&'a DecisionCard),
    Loading,
    Unavailable,
}

impl Cards {
    pub(super) fn state(&self, identifier: &str) -> Option<State<'_>> {
        let card = self.held.get(identifier)?;
        Some(match &card.preview {
            Some(loaded) => State::Loaded(loaded),
            None if card.pending => State::Loading,
            None => State::Unavailable,
        })
    }

    fn start(&mut self, identifier: &str, now: Instant) -> bool {
        if let Some(card) = self.held.get_mut(identifier) {
            if card.pending || now.duration_since(card.requested) < REFRESH_INTERVAL {
                return false;
            }
            card.pending = true;
            card.requested = now;
            return true;
        }
        if self.held.len() >= MAX_CARDS {
            let Some(oldest) = self
                .held
                .iter()
                .filter(|(_, card)| !card.pending)
                .min_by_key(|(_, card)| card.requested)
                .map(|(key, _)| key.clone())
            else {
                return false;
            };
            self.held.remove(&oldest);
        }
        self.held.insert(
            identifier.to_owned(),
            Card {
                requested: now,
                pending: true,
                preview: None,
            },
        );
        true
    }

    fn finish(&mut self, key: &str, result: Result<DecisionCard, Error>) {
        let Some(card) = self.held.get_mut(key) else {
            return;
        };
        card.pending = false;
        card.requested = Instant::now();
        // Retain a card on a temporary failure. A refusal drops it.
        match result {
            Ok(preview) => card.preview = Some(preview),
            Err(Error::NotFound | Error::SignInNeeded | Error::Forbidden) => card.preview = None,
            Err(_) => {}
        }
    }
}

pub(crate) fn want(hub: &mut Hub, keys: Vec<String>, cx: &mut Context<Hub>) {
    let wanted = &mut hub.decision_support.cards.wanted;
    let first = wanted.is_empty();
    wanted.extend(keys);
    if first && !wanted.is_empty() {
        let hub = cx.weak_entity();
        cx.defer(move |cx| _ = hub.update(cx, preload));
    }
}

fn preload(hub: &mut Hub, cx: &mut Context<Hub>) {
    let wanted = std::mem::take(&mut hub.decision_support.cards.wanted);
    read(hub, wanted, cx);
}

/// Asks for what `keys` show in one call, and reads a few decisions at a time
/// where the API gives no card.
pub(super) fn read(hub: &mut Hub, keys: impl IntoIterator<Item = String>, cx: &mut Context<Hub>) {
    let support = &mut hub.decision_support;
    let Some(client) = support.client().cloned() else {
        return;
    };
    let now = Instant::now();
    let keys = keys.into_iter().filter(|id| support.cards.start(id, now));
    let keys: Vec<_> = keys.collect();
    if keys.is_empty() {
        return;
    }
    cx.spawn(async move |hub, cx| {
        let (reader, asked) = (client.clone(), keys.clone());
        let cards = cx.background_spawn(async move { reader.decision_cards(&asked) });
        let (mut shown, mut unanswered) = (Vec::new(), Vec::new());
        for (key, card) in keys.into_iter().zip(cards.await) {
            match card {
                Some(card) => shown.push((key, card)),
                None => unanswered.push(key),
            }
        }
        _ = hub.update(cx, |hub, cx| finish(hub, &client, shown, cx));
        // Several at once, so that a slow one holds up no other.
        let waiting = Rc::new(RefCell::new(unanswered.into_iter()));
        for _ in 0..CONCURRENCY {
            let (hub, client, waiting) = (hub.clone(), client.clone(), waiting.clone());
            cx.spawn(async move |cx| {
                loop {
                    let Some(key) = waiting.borrow_mut().next() else {
                        return;
                    };
                    let (reader, id) = (client.clone(), key.clone());
                    let read = cx.background_spawn(async move { read_preview(&reader, &id) });
                    let shown = vec![(key, read.await)];
                    _ = hub.update(cx, |hub, cx| finish(hub, &client, shown, cx));
                }
            })
            .detach();
        }
    })
    .detach();
}

type Shown = (String, Result<DecisionCard, Error>);

fn finish(hub: &mut Hub, client: &Client, shown: Vec<Shown>, cx: &mut Context<Hub>) {
    // Another account has cards of its own.
    if client.account_changed() {
        return;
    }
    for (key, result) in shown {
        hub.decision_support.cards.finish(&key, result);
    }
    cx.notify();
}

#[cfg(test)]
mod tests {
    use super::{Cards, Error, Instant, State};
    use subspace_api_client::model::DecisionStatus;
    use subspace_api_client::reference_cards::DecisionCard;

    #[test]
    fn a_failure_that_passes_keeps_a_preview_and_a_refusal_does_not() {
        let card = || DecisionCard {
            identifier: "D-00042-EXA".into(),
            title: "Ship it?".into(),
            status: DecisionStatus::Accepted,
            version: None,
        };
        for (error, kept) in [
            (Error::UnexpectedStatus(503), true),
            (Error::Network, true),
            (Error::NotFound, false),
            (Error::SignInNeeded, false),
            (Error::Forbidden, false),
        ] {
            let mut cards = Cards::default();
            assert!(cards.start("D-00042-EXA", Instant::now()));
            cards.finish("D-00042-EXA", Ok(card()));
            cards.finish("D-00042-EXA", Err(error));
            let loaded = matches!(cards.state("D-00042-EXA"), Some(State::Loaded(_)));
            assert_eq!(loaded, kept, "after {error}");
        }
    }
}
