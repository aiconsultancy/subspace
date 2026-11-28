//! A verified captain's IRC message points to a proposal the API can answer.

use std::collections::HashMap;
use std::time::Duration;

use chrono::{Local, Utc};
use gpui_kit::component::radio::{Radio, RadioGroup};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, AppContext as _, Context, Entity, IntoElement, ParentElement as _, Render,
    SharedString, Styled as _, Task, Window, div,
};
use subspace_api_client::decision_writes::DecisionReview;
use subspace_api_client::model::{DecisionDetail, DecisionStatus};
use subspace_api_client::{Client, Error};
use subspace_client_irc::{DECISION_QUESTION_TAG, Target};
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::action::{Intent, action_button, main_action};
use subspace_framework::lucide::IconName;

use crate::conversation::{Conversation, ConversationEvent};
use crate::fleet::Rank;
use crate::markup::Ref;
use crate::state::Entry;
use crate::transcript::RowContext;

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

    fn answer(&mut self, review: DecisionReview, cx: &mut Context<Self>) {
        let Some(detail) = self.detail.as_ref().filter(|detail| self.active(detail)) else {
            return;
        };
        let Some(version) = detail.version else {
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

    fn content(
        &self,
        detail: &DecisionDetail,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let open = action_button(
            "open-decision-question",
            Intent::Quiet,
            Some(IconName::Scale),
            "Open decision",
        )
        .on_click(cx.listener(|this, _, _, cx| (this.open)(this.source.decision.clone(), cx)));
        let settings = detail
            .choices
            .as_ref()
            .filter(|_| self.active(detail) && self.error.is_none());
        v_flex()
            .gap_2()
            .p_3()
            .my_1()
            .w_full()
            .max_w(gpui_kit::rems(35.))
            .rounded(tokens.control_radius)
            .border_1()
            .border_color(tokens.line)
            .child(
                div()
                    .text_color(tokens.fg_strong)
                    .child(detail.title.clone()),
            )
            .children(settings.map(|choices| self.options(choices, detail, tokens, cx)))
            .children(settings.is_none().then(|| {
                div()
                    .text_color(tokens.muted)
                    .child(self.state_text(detail))
            }))
            .child(h_flex().child(open))
            .into_any_element()
    }

    fn state_text(&self, detail: &DecisionDetail) -> SharedString {
        if self.sending.is_some() {
            return "Saving answer…".into();
        }
        if let Some(error) = self.error {
            return error.into();
        }
        match detail.status {
            DecisionStatus::Proposed
                if detail
                    .chat_expires_at
                    .is_some_and(|expiry| expiry <= Utc::now()) =>
            {
                "Chat answer window ended. This decision is still open.".into()
            }
            DecisionStatus::Accepted => detail.selected_option().map_or_else(
                || "Decision accepted.".into(),
                |option| format!("Accepted · {}", option.label).into(),
            ),
            DecisionStatus::Rejected => "Proposal rejected.".into(),
            _ => "View the current proposal in Decisions.".into(),
        }
    }

    fn options(
        &self,
        choices: &subspace_api_client::model::DecisionChoices,
        detail: &DecisionDetail,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let options = choices.options.clone();
        let selected = self.selected.as_deref();
        let radios = RadioGroup::vertical("question-options")
            .selected_index(
                choices
                    .options
                    .iter()
                    .position(|option| Some(option.id.as_str()) == selected),
            )
            .children(choices.options.iter().map(|option| {
                let label = if option.id == choices.recommended_option_id {
                    format!("{} · Recommended", option.label)
                } else {
                    option.label.clone()
                };
                Radio::new(option.id.clone()).label(label)
            }))
            .on_change(cx.listener(move |this, index: &usize, _, cx| {
                if let Some(option) = options.get(*index) {
                    this.selected = Some(option.id.clone());
                    cx.notify();
                }
            }));
        let alternate = selected
            .filter(|id| *id != choices.recommended_option_id)
            .and_then(|id| detail.option(id));
        let Some(recommended) = detail.option(&choices.recommended_option_id) else {
            return div().into_any_element();
        };
        let (label, option) = alternate.map_or(("Approve recommendation", recommended), |option| {
            ("Confirm choice", option)
        });
        let answer = DecisionReview::Choose {
            id: option.id.clone(),
            label: option.label.clone(),
        };
        v_flex()
            .gap_2()
            .child(radios)
            .children(detail.chat_expires_at.map(|expiry| {
                div().text_color(tokens.muted).child(format!(
                    "Answer in chat until {}",
                    expiry.with_timezone(&Local).format("%H:%M")
                ))
            }))
            .children(
                (!detail.why.is_empty())
                    .then(|| div().text_color(tokens.muted).child(detail.why.clone())),
            )
            .child(
                h_flex()
                    .gap_2()
                    .flex_wrap()
                    .child(
                        main_action("answer-decision-question", IconName::Check, label).on_click(
                            cx.listener(move |this, _, _, cx| this.answer(answer.clone(), cx)),
                        ),
                    )
                    .child(
                        action_button("reject-decision-question", Intent::Neutral, None, "Reject")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.answer(DecisionReview::Reject, cx)
                            })),
                    ),
            )
            .into_any_element()
    }
}

impl Render for Question {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        div().children(
            self.detail
                .as_ref()
                .filter(|_| !self.client.account_changed())
                .map(|detail| self.content(detail, &tokens, cx)),
        )
    }
}
