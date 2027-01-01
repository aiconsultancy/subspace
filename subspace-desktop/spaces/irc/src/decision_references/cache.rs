//! Bound preloads and deduplicate concurrent reads within the current account.

use std::collections::{BTreeSet, HashMap};
use std::time::{Duration, Instant};

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::reference_cards::{Answer, DecisionCard};
use subspace_api_client::{Client, Error};

use super::read_previews;
use crate::hub::Hub;

const REFRESH_INTERVAL: Duration = Duration::from_secs(30);
const MAX_CARDS: usize = 256;
const CONCURRENCY: usize = 6;

#[derive(Default)]
pub(super) struct Cards {
    held: HashMap<String, Card>,
    /// What the rows of this frame show, to be asked for together.
    wanted: BTreeSet<String>,
    /// The decision last hovered, which is read before the others.
    hovered: Option<String>,
}

struct Card {
    /// None when the API has no card for it, so that its decision is to be read.
    requested: Option<Instant>,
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
            let fresh = |at| now.duration_since(at) < REFRESH_INTERVAL;
            if card.pending || card.requested.is_some_and(fresh) {
                return false;
            }
            card.pending = true;
            card.requested = Some(now);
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
                requested: Some(now),
                pending: true,
                preview: None,
            },
        );
        true
    }

    fn finish(&mut self, key: &str, answer: Answer<DecisionCard>) {
        let Some(card) = self.held.get_mut(key) else {
            return;
        };
        card.pending = false;
        card.requested = answer.is_some().then(Instant::now);
        // Retain a card on a temporary failure. A refusal drops it.
        match answer {
            Some(Ok(preview)) => card.preview = Some(preview),
            Some(Err(Error::NotFound | Error::SignInNeeded | Error::Forbidden)) => {
                card.preview = None;
            }
            _ => {}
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

/// Asks for the cards of a frame in one call. Decisions without a card are
/// read a few at a time, and a later frame asks again for the others.
fn preload(hub: &mut Hub, cx: &mut Context<Hub>) {
    let cards = &mut hub.decision_support.cards;
    let wanted = std::mem::take(&mut cards.wanted);
    let (mut single, together): (Vec<_>, Vec<_>) = wanted.into_iter().partition(|id| {
        let held = cards.held.get(id);
        held.is_some_and(|card| card.requested.is_none())
    });
    // The call was still out when it was hovered, so it starts beside the limit.
    let hovered = cards.hovered.take_if(|id| single.contains(id));
    single.sort_by_key(|id| Some(id) != hovered.as_ref());
    let pending = cards.held.values().filter(|card| card.pending).count();
    let free = CONCURRENCY.saturating_sub(pending) + usize::from(hovered.is_some());
    for key in single.into_iter().take(free) {
        ask(hub, vec![key], read_previews, cx);
    }
    ask(hub, together, Client::decision_cards, cx);
}

/// Reads the decision under the pointer now, whatever else is on its way, or
/// as soon as the call for its card brings none.
pub(super) fn read(hub: &mut Hub, key: String, cx: &mut Context<Hub>) {
    hub.decision_support.cards.hovered = Some(key.clone());
    ask(hub, vec![key], read_previews, cx);
}

/// Asks `read` for those of `keys` that are due.
fn ask(
    hub: &mut Hub,
    mut keys: Vec<String>,
    read: fn(&Client, &[String]) -> Vec<Answer<DecisionCard>>,
    cx: &mut Context<Hub>,
) {
    let support = &mut hub.decision_support;
    let Some(client) = support.client().cloned() else {
        return;
    };
    let now = Instant::now();
    keys.retain(|id| support.cards.start(id, now));
    if keys.is_empty() {
        return;
    }
    cx.spawn(async move |hub, cx| {
        let (reader, asked) = (client.clone(), keys.clone());
        let answers = cx.background_spawn(async move { read(&reader, &asked) });
        let answers = answers.await;
        _ = hub.update(cx, |hub, cx| {
            // Another account has cards of its own.
            if client.account_changed() {
                return;
            }
            let cards = &mut hub.decision_support.cards;
            for (key, answer) in keys.into_iter().zip(answers) {
                cards.finish(&key, answer);
                cards.wanted.insert(key);
            }
            preload(hub, cx);
            cx.notify();
        });
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::TestAppContext;
    use subspace_api_client::model::DecisionStatus;
    use subspace_framework::client_test_support::Mock;

    #[test]
    fn a_failure_that_passes_keeps_a_preview_and_a_refusal_does_not() {
        let card = || DecisionCard {
            identifier: "D-00042-EXA".into(),
            title: "Ship it?".into(),
            status: DecisionStatus::Accepted,
            version: None,
        };
        for (answer, kept) in [
            (Some(Error::UnexpectedStatus(503)), true),
            (Some(Error::Network), true),
            (None, true),
            (Some(Error::NotFound), false),
            (Some(Error::SignInNeeded), false),
            (Some(Error::Forbidden), false),
        ] {
            let mut cards = Cards::default();
            assert!(cards.start("D-00042-EXA", Instant::now()));
            cards.finish("D-00042-EXA", Some(Ok(card())));
            cards.finish("D-00042-EXA", answer.map(Err));
            let loaded = matches!(cards.state("D-00042-EXA"), Some(State::Loaded(_)));
            assert_eq!(loaded, kept, "after {answer:?}");
        }
    }

    #[gpui_kit::test]
    fn without_cards_all_frames_share_one_limit_and_a_hover_waits_for_none(
        cx: &mut TestAppContext,
    ) {
        let mock = Mock::new(|request| match request.path.as_str() {
            "/api/v1/me" => (
                200,
                r#"{"userId":"me","kind":"human","displayName":"Ada"}"#.into(),
            ),
            path if path.starts_with("/api/v1/decisions/") => (503, String::new()),
            _ => (200, r#"{"items":[{"identifier":"D-00042-EXA"}]}"#.into()),
        });
        let client = Client::loopback(&format!("{}/api", mock.base_url()), None).unwrap();
        let hub = cx.update(|cx| crate::hub::install_for_test(&crate::tests::settings(), cx));
        hub.update(cx, |hub, cx| {
            hub.decision_support.probe(move || Ok(client), cx)
        });
        cx.run_until_parked();
        let frame = |first: usize| (first..first + 20).map(|it| format!("D-{it:05}-EXA"));
        let read = || {
            let requests = mock.requests();
            let reads = requests.iter().filter(|it| it.path.contains("/decisions/"));
            reads.count()
        };
        // Each frame reads some of its decisions and leaves the others to a
        // later one, apart from one that is hovered while the call is out.
        for (first, hovered) in [(100, 1), (200, 0)] {
            let before = read();
            hub.update(cx, |hub, cx| want(hub, frame(first).collect(), cx));
            if hovered == 1 {
                hub.update(cx, |hub, cx| super::read(hub, "D-00119-EXA".into(), cx));
                assert_eq!(read(), before, "the call is out");
            }
            cx.run_until_parked();
            assert_eq!(read(), before + CONCURRENCY + hovered);
        }
        let requests = mock.requests();
        assert!(requests.iter().any(|it| it.path.ends_with("D-00119-EXA")));
        hub.update(cx, |hub, cx| {
            let pending = |hub: &Hub| {
                let held = hub.decision_support.cards.held.values();
                held.filter(|card| card.pending).count()
            };
            for first in [100, 200] {
                hub.decision_support.cards.wanted = frame(first).collect();
                preload(hub, cx);
                assert_eq!(pending(hub), CONCURRENCY);
            }
            super::read(hub, "D-00219-EXA".into(), cx);
            assert_eq!(pending(hub), CONCURRENCY + 1);
        });
    }
}
