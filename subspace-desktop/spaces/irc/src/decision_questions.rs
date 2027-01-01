//! A verified captain's IRC message points to a proposal the API can answer.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use chrono::Utc;
use gpui_kit::{AnyElement, App, AppContext as _, Context, Entity, IntoElement, Task, WeakEntity};
use subspace_api_client::decision_writes::DecisionReview;
use subspace_api_client::model::{DecisionDetail, DecisionStatus};
use subspace_api_client::{Client, Error};

use crate::conversation::{Conversation, ConversationEvent};
use crate::hub::Hub;
use crate::markup::Ref;
use crate::state::Entry;
use crate::transcript::RowContext;

mod changes;
mod source;
mod view;
pub(crate) use changes::Changes;
use source::Source;

const RECENT_QUESTIONS: usize = 12;
/// How often a question is read while nothing announces its changes.
const REFRESH_INTERVAL: Duration = Duration::from_secs(20);

#[derive(Default)]
pub(crate) struct Questions {
    cards: HashMap<i64, Entity<Question>>,
    /// Whether the conversation was on screen, in a window in front.
    shown: bool,
}

pub(crate) fn follow(conversation: &mut Conversation, cx: &mut Context<Conversation>) {
    let hub = conversation.hub.read(cx);
    let Some((client, reader)) = hub.decision_support.reader() else {
        conversation.decision_questions.cards.clear();
        return;
    };
    let client = client.clone();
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
    let shown = hub.in_view(&conversation.buffer);
    let questions = &mut conversation.decision_questions;
    questions.cards.retain(|seq, question| {
        sources.contains_key(seq) && !question.read(cx).client.account_changed()
    });
    let returned = shown && !questions.shown;
    questions.shown = shown;
    for question in questions.cards.values().filter(|_| returned) {
        question.update(cx, Question::returned);
    }
    let owner = cx.entity().downgrade();
    let mut added = Vec::new();
    for (seq, source) in sources {
        questions.cards.entry(seq).or_insert_with(|| {
            let owner = owner.clone();
            let open = move |decision: String, cx: &mut App| {
                _ = owner.update(cx, |_, cx| {
                    cx.emit(ConversationEvent::Open(Ref::Decision(decision)))
                });
            };
            let hub = conversation.hub.downgrade();
            let account = (client.clone(), reader.human);
            let question = cx.new(|cx| Question::new(source, account, hub, Box::new(open), cx));
            added.push(question.downgrade());
            question
        });
    }
    if !added.is_empty() {
        let hub = conversation.hub.clone();
        hub.update(cx, |hub, _| changes::add(hub, added));
    }
}

pub(crate) fn view(entry: &Entry, context: &RowContext, cx: &App) -> Option<AnyElement> {
    let conversation = context.conversation.upgrade()?;
    let question = conversation
        .read(cx)
        .decision_questions
        .cards
        .get(&entry.seq)?;
    Some(question.clone().into_any_element())
}

type OpenDecision = Box<dyn Fn(String, &mut App)>;

struct Question {
    source: Source,
    client: Client,
    hub: WeakEntity<Hub>,
    open: OpenDecision,
    detail: Option<Box<DecisionDetail>>,
    selected: Option<String>,
    may_answer: bool,
    error: Option<&'static str>,
    /// Whether it still waits for an answer, as far as is known.
    pending: bool,
    /// When the last read ended, and whether it failed.
    read: Option<(Instant, bool)>,
    _refresh: Task<()>,
    _expiry: Option<Task<()>>,
    sending: Option<Task<()>>,
}

impl Question {
    fn new(
        source: Source,
        (client, human): (Client, bool),
        hub: WeakEntity<Hub>,
        open: OpenDecision,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut question = Self {
            source,
            client,
            hub,
            open,
            detail: None,
            selected: None,
            may_answer: human,
            error: None,
            pending: true,
            read: None,
            _refresh: Task::ready(()),
            _expiry: None,
            sending: None,
        };
        question.read_again(cx);
        question
    }

    /// Reads the decision now, and then on a clock for as long as it waits for
    /// an answer and nothing would announce its changes.
    fn read_again(&mut self, cx: &mut Context<Self>) {
        let (client, hub) = (self.client.clone(), self.hub.clone());
        let id = self.source.decision.clone();
        self._refresh = cx.spawn(async move |this, cx| {
            while !client.account_changed() {
                let (reader, id) = (client.clone(), id.clone());
                let detail = cx
                    .background_spawn(async move { reader.decision(&id) })
                    .await;
                let pending = this.update(cx, |this, cx| this.land(detail, cx));
                _ = hub.update(cx, changes::follow);
                if !matches!(pending, Ok(true)) {
                    break;
                }
                loop {
                    cx.background_executor().timer(REFRESH_INTERVAL).await;
                    if !this.read_with(cx, Self::announced).unwrap_or_default() {
                        break;
                    }
                }
            }
        });
    }

    /// Takes in the reply to a read. Returns whether the decision still waits
    /// for an answer.
    fn land(&mut self, detail: Result<DecisionDetail, Error>, cx: &mut Context<Self>) -> bool {
        self.read = Some((cx.background_executor().now(), detail.is_err()));
        self.pending = match detail {
            Ok(detail) if self.source.matches(&detail) => {
                self.apply(detail, cx);
                self.waits()
            }
            Ok(_) | Err(Error::NotFound | Error::Forbidden) => {
                self.detail = None;
                self._expiry = None;
                false
            }
            Err(_) => self.waits(),
        };
        cx.notify();
        self.pending
    }

    fn waits(&self) -> bool {
        let detail = self.detail.as_ref();
        detail.is_none_or(|detail| detail.status == DecisionStatus::Proposed)
    }

    /// The project to follow while the decision waits for an answer. The API
    /// announces nothing of an archived one.
    fn project(&self) -> Option<&str> {
        let detail = self.detail.as_ref().filter(|_| self.pending)?;
        let archived = detail.project.as_ref().is_some_and(|it| it.archived);
        (!archived).then_some(detail.project_id.as_str())
    }

    /// Whether the API would have said so, had the decision changed since it
    /// was read.
    fn announced(&self, cx: &App) -> bool {
        let read = self.read.is_some_and(|(_, failed)| !failed);
        let hub = self.hub.upgrade().filter(|_| read);
        hub.zip(self.project())
            .is_some_and(|(hub, project)| hub.read(cx).decision_questions.covers(project))
    }

    /// The person is back at the conversation. The computer may have slept,
    /// and a stream that is gone counts as open for a while.
    fn returned(&mut self, cx: &mut Context<Self>) {
        let now = cx.background_executor().now();
        let due = |(at, _): (Instant, _)| now.duration_since(at) >= REFRESH_INTERVAL;
        if self.pending && self.read.is_some_and(due) {
            self.read_again(cx);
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
                        _ = this.update(cx, |this, cx| {
                            cx.notify();
                            this.read_again(cx);
                        });
                    })
                });
        }
        self.detail = Some(Box::new(detail));
    }

    fn active(&self, detail: &DecisionDetail) -> bool {
        self.may_answer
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
                    Err(_)
                        if this
                            .detail
                            .as_ref()
                            .is_some_and(|detail| this.active(detail)) =>
                    {
                        this.error = Some("The answer could not be confirmed. Check the decision.")
                    }
                    Err(_) => {}
                }
                cx.notify();
            });
        }));
        cx.notify();
    }
}

#[cfg(test)]
mod tests;
