//! Cards: what a reference shows, for many records in one call. A card answers
//! exactly when the record's own endpoint would.
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};

use crate::model::{DecisionStatus, LastActivity, Person, PullRequestSummary};
use crate::search_cache::{Cache, Source};
use crate::{Backend, Client, Error, transport};

/// The most references that one call takes.
const MAX_REFERENCES: usize = 50;

/// What the server said of one reference: nothing when it gave no card that
/// this client can read, as an older one does. The record is then to be read.
pub type Answer<C> = Option<Result<C, Error>>;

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
    pub progress: Option<CardProgress>,
    pub assignee: Option<Person>,
    pub owner: Option<Person>,
    pub priority: i32,
    pub due_date: Option<String>,
    pub ready_for_agents: bool,
    pub pull_request_summary: Option<PullRequestSummary>,
    pub last_activity: Option<LastActivity>,
}

#[derive(Clone, Deserialize)]
pub(crate) struct CardState {
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
}

/// How many of a tracker's issues are done.
#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
pub struct CardProgress {
    pub done: i32,
    pub total: i32,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct DecisionCard {
    pub identifier: String,
    pub title: String,
    pub status: DecisionStatus,
    /// Absent from a server of an earlier build.
    pub version: Option<u32>,
}

// qual:allow(coupling, oi) reason: "The cards are one call of the client, with its transport and the search cache behind them."
impl Client {
    pub(crate) fn issue_cards(&self, references: &[&str]) -> Vec<Answer<IssueCard>> {
        let cache = Cache::for_client(self, Source::Issues);
        let answers = self.cards("issue", references);
        if let Some(cache) = cache {
            let gone = references.iter().zip(&answers);
            let gone = gone.filter(|(_, answer)| matches!(answer, Some(Err(Error::NotFound))));
            let gone = gone.map(|(key, _)| key.to_ascii_uppercase());
            cache.remove(&gone.collect::<Vec<_>>());
        }
        answers
    }

    /// What `references` to decisions show, in order.
    pub fn decision_cards(&self, references: &[String]) -> Vec<Answer<DecisionCard>> {
        let references: Vec<_> = references.iter().map(String::as_str).collect();
        self.cards("decision", &references)
    }

    /// The cards of `kind`, which also names the field that holds each.
    fn cards<C: DeserializeOwned>(&self, kind: &str, references: &[&str]) -> Vec<Answer<C>> {
        let answers = |references: &[&str]| {
            let items = self.resolve(references);
            let answer = |reference: &&str| match &items {
                Ok(items) => card(items, kind, reference),
                // In the middle of an upgrade an older server can answer the
                // call, and then this is not about a record.
                Err(Error::NotFound) => None,
                Err(error) => Some(Err(*error)),
            };
            references.iter().map(answer).collect::<Vec<_>>()
        };
        references
            .chunks(MAX_REFERENCES)
            .flat_map(answers)
            .collect()
    }

    /// What the server says of `references`, which is nothing when it has no
    /// cards or cannot tell for the moment.
    fn resolve(&self, references: &[&str]) -> Result<Vec<Value>, Error> {
        #[derive(Deserialize)]
        struct Reply {
            items: Vec<Value>,
        }
        if self.backend != Backend::Subspace {
            return Ok(Vec::new());
        }
        let features = match self.known_features() {
            Err(error @ (Error::SignInNeeded | Error::Forbidden)) => return Err(error),
            features => features.unwrap_or_default(),
        };
        if !features.iter().any(|name| name == "referenceCards") {
            return Ok(Vec::new());
        }
        let url = self.endpoint(&["resolve"], &[])?;
        let body = json!({ "references": references });
        let reply = transport::post_json(self, &url, &body, transport::READ_TIMEOUT)
            .map_err(|error| crate::route::blocking_failure(&error))?;
        let reply: Reply = transport::read_json(transport::check_response(reply)?)?;
        self.current()?;
        Ok(reply.items)
    }
}

fn card<C: DeserializeOwned>(items: &[Value], kind: &str, reference: &str) -> Answer<C> {
    let wanted = |item: &&Value| item["reference"] == reference && item["kind"] == kind;
    let card = items.iter().find(wanted)?.get(kind)?;
    if card.is_null() {
        return Some(Err(Error::NotFound));
    }
    C::deserialize(card).ok().map(Ok)
}
