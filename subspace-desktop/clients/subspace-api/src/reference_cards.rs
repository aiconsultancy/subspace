//! Short cards: what the label of a reference shows, for up to 50 records in
//! one call. A card answers exactly when the record's own endpoint would.
use std::collections::HashMap;

use serde::Deserialize;
use serde_json::json;

use crate::model::{DecisionStatus, Me, Progress};
use crate::search_cache::{self, Cache, Source};
use crate::{Backend, Client, Error, transport};

/// The most references that one call takes.
pub const MAX_REFERENCES: usize = 50;

/// The cards by reference, none for a record that the person cannot open. A
/// server that is older than its `/me` said, as in the middle of an upgrade,
/// leaves references out.
type Cards<C> = HashMap<String, Option<C>>;

/// What the call said of `reference`. None when its record is to be read.
pub(crate) fn answer<C: Clone>(
    cards: &Result<Cards<C>, Error>,
    reference: &str,
) -> Option<Result<C, Error>> {
    match cards {
        Ok(cards) => Some(cards.get(reference)?.clone().ok_or(Error::NotFound)),
        Err(error) => Some(Err(*error)),
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IssueCard {
    pub identifier: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub title: String,
    pub summary: Option<String>,
    pub state: CardState,
    pub archived_at: Option<String>,
    progress: Option<CardProgress>,
    pub assignee: Option<CardPerson>,
    pub owner: Option<CardPerson>,
}

#[derive(Clone, Deserialize)]
pub(crate) struct CardState {
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CardPerson {
    pub display_name: String,
    pub kind: String,
}

#[derive(Clone, Copy, Deserialize)]
struct CardProgress {
    done: i32,
    total: i32,
}

impl IssueCard {
    pub(crate) fn progress(&self) -> Option<Progress> {
        self.progress.map(|progress| Progress {
            done: progress.done,
            total: progress.total,
            canceled: 0,
            duplicate: 0,
            sample: Vec::new(),
            has_more: false,
        })
    }
}

/// What a reference to a decision shows.
#[derive(Clone, Deserialize)]
#[non_exhaustive]
pub struct DecisionCard {
    pub identifier: String,
    pub title: String,
    pub status: DecisionStatus,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Card {
    Issue {
        reference: String,
        issue: Option<Box<IssueCard>>,
    },
    Decision {
        reference: String,
        decision: Option<DecisionCard>,
    },
    #[serde(other)]
    Other,
}

// qual:allow(coupling, oi) reason: "The cards are one call of the client, with its transport and the search cache behind them."
impl Client {
    /// Whether the server of `me` answers references to issues, decisions and
    /// documents with cards.
    pub fn serves_reference_cards(&self, me: &Me) -> bool {
        self.backend == Backend::Subspace && me.has_feature("referenceCards")
    }

    pub(crate) fn issue_cards(&self, references: &[&str]) -> Result<Cards<Box<IssueCard>>, Error> {
        let cache = Cache::for_client(self, Source::Issues);
        let cards = self.cards(references, |card| match card {
            Card::Issue { reference, issue } => Some((reference, issue)),
            _ => None,
        })?;
        if let Some(cache) = cache {
            // A removal ends the cache's lease, so it comes last.
            cache.add_absent(
                cards
                    .values()
                    .flatten()
                    .map(|card| search_cache::issue_card(card)),
            );
            let gone = cards.iter().filter(|(_, card)| card.is_none());
            let gone: Vec<_> = gone.map(|(key, _)| key.to_ascii_uppercase()).collect();
            cache.remove(&gone);
        }
        Ok(cards)
    }

    /// What `references` to at most [`MAX_REFERENCES`] decisions show, in
    /// order: from one call when the server serves `cards`, else from each
    /// record.
    pub fn decision_labels(
        &self,
        references: &[String],
        cards: bool,
    ) -> Vec<Result<DecisionCard, Error>> {
        let cards = cards.then(|| self.decision_cards(references));
        let label = |reference: &String| {
            let card = cards.as_ref().and_then(|cards| answer(cards, reference));
            card.unwrap_or_else(|| self.decision_label(reference))
        };
        references.iter().map(label).collect()
    }

    fn decision_cards(&self, references: &[String]) -> Result<Cards<DecisionCard>, Error> {
        self.cards(references, |card| match card {
            Card::Decision {
                reference,
                decision,
            } => Some((reference, decision)),
            _ => None,
        })
    }

    fn decision_label(&self, reference: &str) -> Result<DecisionCard, Error> {
        let item = self.decision(reference)?.item;
        Ok(DecisionCard {
            identifier: item.identifier.unwrap_or_else(|| reference.into()),
            title: item.title,
            status: item.status,
        })
    }

    fn cards<C>(
        &self,
        references: &[impl serde::Serialize],
        wanted: fn(Card) -> Option<(String, Option<C>)>,
    ) -> Result<Cards<C>, Error> {
        #[derive(Deserialize)]
        struct Reply {
            items: Vec<Card>,
        }
        let url = self.endpoint(&["resolve"], &[])?;
        let body = json!({ "references": references });
        let reply = transport::post_json(self, &url, &body, transport::READ_TIMEOUT)
            .map_err(|error| crate::route::blocking_failure(&error))?;
        let reply: Reply = transport::read_json(transport::check_response(reply)?)?;
        self.current()?;
        Ok(reply.items.into_iter().filter_map(wanted).collect())
    }
}
