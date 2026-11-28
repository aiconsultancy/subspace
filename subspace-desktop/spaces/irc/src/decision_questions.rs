//! A verified captain's IRC message points to a proposal the API can answer.

use std::collections::HashMap;
use std::time::Duration;

use chrono::Utc;
use gpui_kit::{AnyElement, App, AppContext as _, Context, Entity, IntoElement, Task};
use subspace_api_client::decision_writes::DecisionReview;
use subspace_api_client::model::{DecisionDetail, DecisionStatus};
use subspace_api_client::{Client, Error};
use subspace_client_irc::{DECISION_QUESTION_TAG, Target};

use crate::conversation::{Conversation, ConversationEvent};
use crate::fleet::Rank;
use crate::markup::Ref;
use crate::state::Entry;
use crate::transcript::RowContext;

mod view;

const RECENT_QUESTIONS: usize = 12;
const REFRESH_INTERVAL: Duration = Duration::from_secs(20);

#[derive(Default)]
pub(crate) struct Questions(HashMap<i64, Entity<Question>>);

struct Source {
    decision: String,
    account: String,
    message: String,
}

impl Source {
    fn from_entry(entry: &Entry, conversation: &Conversation) -> Option<Self> {
        let line = &entry.line;
        let account = line.account.as_deref()?;
        if conversation
            .roster
            .verified(line.from.as_deref()?, Some(account))
            != Some(Rank::Captain)
        {
            return None;
        }
        let decision = line
            .client_tags
            .get(DECISION_QUESTION_TAG)
            .map(String::as_str)
            .or_else(|| plain_reference(&line.text))?;
        subspace_framework::contracts::decisions::link(decision)?;
        let channel = match &conversation.buffer.target {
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
    let Some(buffer) = hub.state.buffer(&conversation.buffer) else {
        return;
    };
    let sources: HashMap<_, _> = buffer
        .entries
        .iter()
        .rev()
        .filter_map(|entry| {
            Source::from_entry(entry, conversation).map(|source| (entry.seq, source))
        })
        .take(RECENT_QUESTIONS)
        .collect();
    conversation.decision_questions.0.retain(|seq, question| {
        sources.contains_key(seq) && !question.read(cx).client.account_changed()
    });
    let owner = cx.entity().downgrade();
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
                cx.new(|cx| Question::new(source, client.clone(), Box::new(open), cx))
            });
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
    may_answer: bool,
    error: Option<&'static str>,
    _refresh: Task<()>,
    sending: Option<Task<()>>,
}

impl Question {
    fn new(source: Source, client: Client, open: OpenDecision, cx: &mut Context<Self>) -> Self {
        let reference = source.decision.clone();
        let reader = client.clone();
        let refresh = cx.spawn(async move |this, cx| {
            let profile = reader.clone();
            let human = cx
                .background_spawn(async move { profile.me().is_ok_and(|me| me.kind == "human") })
                .await;
            loop {
                if reader.account_changed() {
                    break;
                }
                _ = this.update(cx, |this, cx| {
                    if this.detail.as_ref().is_some_and(|detail| {
                        detail
                            .chat_expires_at
                            .is_some_and(|expiry| expiry <= Utc::now())
                    }) {
                        cx.notify();
                    }
                });
                let client = reader.clone();
                let id = reference.clone();
                let detail = cx
                    .background_spawn(async move { client.decision(&id) })
                    .await;
                let pending = this.update(cx, |this, cx| {
                    this.may_answer = human;
                    match detail {
                        Ok(detail) if this.source.matches(&detail) => this.apply(detail),
                        Ok(_) | Err(Error::NotFound | Error::Forbidden) => {
                            this.detail = None;
                            cx.notify();
                            return false;
                        }
                        Err(_) => {}
                    }
                    cx.notify();
                    this.detail
                        .as_ref()
                        .is_none_or(|detail| detail.status == DecisionStatus::Proposed)
                });
                if !matches!(pending, Ok(true)) {
                    break;
                }
                let wait = this.update(cx, |this, _| this.until_refresh());
                cx.background_executor()
                    .timer(wait.unwrap_or(REFRESH_INTERVAL))
                    .await;
            }
        });
        Self {
            source,
            client,
            open,
            detail: None,
            selected: None,
            may_answer: false,
            error: None,
            _refresh: refresh,
            sending: None,
        }
    }

    fn apply(&mut self, detail: DecisionDetail) {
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
        if detail.status != DecisionStatus::Proposed
            || detail
                .chat_expires_at
                .is_some_and(|expiry| expiry <= Utc::now())
        {
            self.error = None;
        }
        self.detail = Some(Box::new(detail));
    }

    fn until_refresh(&self) -> Duration {
        self.detail
            .as_ref()
            .and_then(|detail| detail.chat_expires_at)
            .and_then(|expiry| (expiry - Utc::now()).to_std().ok())
            .filter(|until| !until.is_zero())
            .map_or(REFRESH_INTERVAL, |until| until.min(REFRESH_INTERVAL))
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
                    Ok(detail) => {
                        this.apply(detail);
                        this.error = None;
                    }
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
