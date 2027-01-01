//! A verified captain's IRC message points to a proposal the API can answer.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use chrono::Utc;
use gpui_kit::{AnyElement, App, AppContext as _, Context, Entity, IntoElement, Task};
use subspace_api_client::decision_writes::DecisionReview;
use subspace_api_client::model::{DecisionDetail, DecisionStatus};
use subspace_api_client::reference_cards::{Answer, DecisionCard};
use subspace_api_client::{Client, Error};
use subspace_client_irc::{DECISION_QUESTION_TAG, Line, Target};

use crate::conversation::{Conversation, ConversationEvent};
use crate::decision_references::is_person;
use crate::fleet::{Rank, Roster};
use crate::markup::Ref;
use crate::state::Entry;
use crate::transcript::RowContext;

mod clock;
mod view;
pub(crate) use clock::Clock;

const RECENT_QUESTIONS: usize = 12;
const REFRESH_INTERVAL: Duration = Duration::from_secs(20);
/// How long a decision goes without being read in full while its version stays
/// the same. A version says nothing of who may see what it asks to approve, of
/// an archived project or of a captain's new IRC account.
const WHOLE_FOR: Duration = Duration::from_secs(15 * 60);

#[derive(Default)]
pub(crate) struct Questions(HashMap<i64, Entity<Question>>);

struct Source {
    decision: String,
    account: String,
    message: String,
}

impl Source {
    fn from_line(line: &Line, roster: &Roster) -> Option<Self> {
        let account = line.account.as_deref()?;
        if roster.verified(line.from.as_deref()?, Some(account)) != Some(Rank::Captain) {
            return None;
        }
        let decision = line
            .client_tags
            .get(DECISION_QUESTION_TAG)
            .map(String::as_str)
            .or_else(|| plain_reference(&line.text))?;
        subspace_framework::contracts::decisions::link(decision)?;
        let channel = match &line.buffer.target {
            Target::Channel(channel) | Target::Query(channel) => channel,
            Target::Server => return None,
        };
        Some(Self {
            decision: decision.to_owned(),
            account: account.to_owned(),
            message: format!("{channel}/{}", line.id.as_deref()?),
        })
    }

    fn matches(&self, detail: &DecisionDetail) -> bool {
        detail
            .identifier
            .as_deref()
            .is_some_and(|id| id.eq_ignore_ascii_case(&self.decision))
            && detail
                .recorder_irc_account
                .as_deref()
                .is_some_and(|account| account.eq_ignore_ascii_case(&self.account))
            && detail.choices.is_some()
            && detail.chat_expires_at.is_some()
    }
}

fn plain_reference(text: &str) -> Option<&str> {
    text.trim_start()
        .lines()
        .next()?
        .strip_prefix("Decision requested: ")
        .map(str::trim)
}

pub(crate) fn follow(conversation: &mut Conversation, cx: &mut Context<Conversation>) {
    let hub = conversation.hub.read(cx);
    let Some(client) = hub.decision_support.client().cloned() else {
        conversation.decision_questions.0.clear();
        return;
    };
    let account = (client, hub.decision_support.person());
    let Some(buffer) = hub.state.buffer(&conversation.buffer) else {
        return;
    };
    let sources: HashMap<_, _> = buffer
        .entries
        .iter()
        .rev()
        .filter_map(|entry| {
            Source::from_line(&entry.line, &conversation.roster).map(|source| (entry.seq, source))
        })
        .take(RECENT_QUESTIONS)
        .collect();
    conversation.decision_questions.0.retain(|seq, question| {
        sources.contains_key(seq) && !question.read(cx).client.account_changed()
    });
    let owner = cx.entity().downgrade();
    let mut added = Vec::new();
    for (seq, source) in sources {
        conversation
            .decision_questions
            .0
            .entry(seq)
            .or_insert_with(|| {
                let owner = owner.clone();
                let open = move |decision: String, cx: &mut App| {
                    _ = owner.update(cx, |_, cx| {
                        cx.emit(ConversationEvent::Open(Ref::Decision(decision)))
                    });
                };
                let question =
                    cx.new(|cx| Question::new(source, account.clone(), Box::new(open), cx));
                added.push(question.downgrade());
                question
            });
    }
    if !added.is_empty() {
        let hub = conversation.hub.clone();
        hub.update(cx, |hub, cx| clock::add(hub, added, cx));
    }
}

pub(crate) fn view(entry: &Entry, context: &RowContext, cx: &App) -> Option<AnyElement> {
    let conversation = context.conversation.upgrade()?;
    let question = conversation.read(cx).decision_questions.0.get(&entry.seq)?;
    Some(question.clone().into_any_element())
}

type OpenDecision = Box<dyn Fn(String, &mut App)>;

struct Question {
    source: Source,
    client: Client,
    open: OpenDecision,
    detail: Option<Box<DecisionDetail>>,
    selected: Option<String>,
    /// Whether a person is signed in, who can answer. None until the API tells.
    person: Option<bool>,
    error: Option<&'static str>,
    /// Whether the decision is not this message's, or cannot be read.
    refused: bool,
    /// When it was last read in full. None when it is to be read again.
    whole: Option<Instant>,
    reading: Option<Task<()>>,
    _expiry: Option<Task<()>>,
    sending: Option<Task<()>>,
}

impl Question {
    fn new(
        source: Source,
        (client, person): (Client, Option<bool>),
        open: OpenDecision,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut question = Self {
            source,
            client,
            open,
            detail: None,
            selected: None,
            person,
            error: None,
            refused: false,
            whole: None,
            reading: None,
            _expiry: None,
            sending: None,
        };
        question.read(cx);
        question
    }

    fn read(&mut self, cx: &mut Context<Self>) {
        let (client, id) = (self.client.clone(), self.source.decision.clone());
        let person = self.person;
        let read = cx.background_spawn(async move {
            (person.or_else(|| is_person(&client)), client.decision(&id))
        });
        self.reading = Some(cx.spawn(async move |this, cx| {
            let (person, detail) = read.await;
            _ = this.update(cx, |this, cx| {
                this.person = person;
                this.land(detail, cx);
            });
        }));
    }

    fn land(&mut self, detail: Result<DecisionDetail, Error>, cx: &mut Context<Self>) {
        self.reading = None;
        match detail {
            Ok(detail) if self.source.matches(&detail) => {
                self.whole = Some(cx.background_executor().now());
                self.apply(detail, cx);
            }
            Ok(_) | Err(Error::NotFound | Error::Forbidden) => {
                self.refused = true;
                self.detail = None;
                self._expiry = None;
            }
            Err(_) => {}
        }
        cx.notify();
    }

    /// The decision, while it waits for an answer as far as is known.
    fn waits_for(&self) -> Option<String> {
        let detail = self.detail.as_ref();
        let waits = detail.is_none_or(|detail| detail.status == DecisionStatus::Proposed);
        (waits && !self.refused && !self.client.account_changed())
            .then(|| self.source.decision.clone())
    }

    /// Reads the decision in full unless `card` shows that it is as held.
    fn check(&mut self, card: Answer<DecisionCard>, cx: &mut Context<Self>) {
        let now = cx.background_executor().now();
        let fresh = |at: &Instant| now.duration_since(*at) < WHOLE_FOR;
        let held = self
            .detail
            .as_ref()
            .filter(|_| self.person.is_some() && self.whole.is_some_and(|at| fresh(&at)));
        let current = match card {
            Some(Ok(card)) => held.is_some_and(|held| {
                card.version.is_some() && (held.version, held.status) == (card.version, card.status)
            }),
            // It is asked for again on the next turn of the clock.
            Some(Err(error)) => !matches!(error, Error::NotFound | Error::Forbidden),
            None => false,
        };
        // The person may have answered while the card was on its way.
        if !current && self.reading.is_none() && self.waits_for().is_some() {
            self.read(cx);
        }
    }

    fn apply(&mut self, detail: DecisionDetail, cx: &mut Context<Self>) {
        if self
            .detail
            .as_ref()
            .is_some_and(|prior| prior.version > detail.version)
        {
            return;
        }
        if self
            .detail
            .as_ref()
            .is_some_and(|prior| prior.version != detail.version)
        {
            self.selected = None;
        }
        self.error = None;
        if detail.status != DecisionStatus::Proposed {
            self._expiry = None;
        } else if detail.chat_expires_at
            != self.detail.as_ref().and_then(|prior| prior.chat_expires_at)
        {
            self._expiry = detail
                .chat_expires_at
                .and_then(|expiry| (expiry - Utc::now()).to_std().ok())
                .map(|wait| {
                    cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(wait).await;
                        _ = this.update(cx, |_, cx| cx.notify());
                    })
                });
        }
        self.detail = Some(Box::new(detail));
    }

    fn active(&self, detail: &DecisionDetail) -> bool {
        self.person == Some(true)
            && self.sending.is_none()
            && detail.status == DecisionStatus::Proposed
            && detail
                .chat_expires_at
                .is_some_and(|expires| expires > Utc::now())
            && detail
                .project
                .as_ref()
                .is_none_or(|project| !project.archived)
    }

    fn answer(&mut self, version: u32, review: DecisionReview, cx: &mut Context<Self>) {
        let Some(detail) = self
            .detail
            .as_ref()
            .filter(|detail| detail.version == Some(version) && self.active(detail))
        else {
            return;
        };
        let client = self.client.clone();
        let id = detail.id.clone();
        let reference = self.source.message.clone();
        let send = cx.background_spawn(async move {
            client.answer_irc_decision(&id, version, review, &reference)
        });
        self.sending = Some(cx.spawn(async move |this, cx| {
            let result = send.await;
            _ = this.update(cx, |this, cx| {
                this.sending = None;
                match result {
                    Ok(detail) => this.apply(detail, cx),
                    Err(_) => {
                        this.whole = None;
                        if this
                            .detail
                            .as_ref()
                            .is_some_and(|detail| this.active(detail))
                        {
                            this.error =
                                Some("The answer could not be confirmed. Check the decision.")
                        }
                    }
                }
                cx.notify();
            });
        }));
        cx.notify();
    }
}

#[cfg(test)]
mod tests;
