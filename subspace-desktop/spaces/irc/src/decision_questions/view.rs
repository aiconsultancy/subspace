//! Decision question cards in the IRC transcript and thread.

use chrono::{Local, Utc};
use gpui_kit::component::radio::{Radio, RadioGroup};
use gpui_kit::component::{Icon, h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, IntoElement, ParentElement as _, Render, SharedString, Styled as _,
    Window, div,
};
use subspace_api_client::decision_writes::DecisionReview;
use subspace_api_client::model::DecisionOptionNotes;
use subspace_api_client::model::{DecisionChoices, DecisionDetail, DecisionStatus};
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::action::{Intent, action_button, main_action};
use subspace_framework::lucide::IconName;

use super::Question;

const CARD_MAX_WIDTH_REM: f32 = 35.;

impl Question {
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
        let body = match settings {
            Some(choices) => self.options(choices, detail, open, tokens, cx),
            None => v_flex()
                .gap_2()
                .child(
                    div()
                        .text_color(tokens.muted)
                        .child(self.state_text(detail)),
                )
                .child(h_flex().child(open))
                .into_any_element(),
        };
        v_flex()
            .gap_2()
            .p_3()
            .my_1()
            .w_full()
            .max_w(gpui_kit::rems(CARD_MAX_WIDTH_REM))
            .rounded(tokens.control_radius)
            .border_1()
            .border_color(tokens.line)
            .child(
                h_flex()
                    .gap_2()
                    .min_w_0()
                    .text_color(tokens.fg_strong)
                    .child(Icon::from(IconName::Scale).size(tokens.secondary_size()))
                    .child(div().min_w_0().child(detail.title.clone())),
            )
            .child(body)
            .into_any_element()
    }

    fn state_text(&self, detail: &DecisionDetail) -> SharedString {
        if self.sending.is_some() {
            return "Saving answer…".into();
        }
        match detail.status {
            DecisionStatus::Proposed
                if detail
                    .chat_expires_at
                    .is_some_and(|expiry| expiry <= Utc::now()) =>
            {
                "Chat answer window ended. This decision is still open.".into()
            }
            DecisionStatus::Proposed => self
                .error
                .unwrap_or("View the current proposal in Decisions.")
                .into(),
            DecisionStatus::Accepted => detail.selected_option().map_or_else(
                || "Decision accepted.".into(),
                |option| format!("Accepted · {}", option.label).into(),
            ),
            DecisionStatus::Rejected => "Proposal rejected.".into(),
            _ => "View the current proposal in Decisions.".into(),
        }
    }

    fn radios(
        &self,
        choices: &DecisionChoices,
        version: u32,
        cx: &mut Context<Self>,
    ) -> RadioGroup {
        let options = choices.options.clone();
        let selected = self.selected.as_deref();
        RadioGroup::vertical("question-options")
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
                if this.detail.as_ref().and_then(|detail| detail.version) == Some(version)
                    && let Some(option) = options.get(*index)
                {
                    this.selected = Some(option.id.clone());
                    cx.notify();
                }
            }))
    }

    fn options(
        &self,
        choices: &DecisionChoices,
        detail: &DecisionDetail,
        open: impl IntoElement,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(version) = detail.version else {
            return h_flex().child(open).into_any_element();
        };
        let selected = self.selected.as_deref();
        let radios = self.radios(choices, version, cx);
        let alternate = selected
            .filter(|id| *id != choices.recommended_option_id)
            .and_then(|id| detail.option(id));
        let Some(recommended) = detail.option(&choices.recommended_option_id) else {
            return h_flex().child(open).into_any_element();
        };
        let (label, option) = alternate.map_or(("Approve recommendation", recommended), |option| {
            ("Confirm choice", option)
        });
        let requires_notes = option.notes == Some(DecisionOptionNotes::Required);
        let answer = DecisionReview::Choose {
            id: option.id.clone(),
            label: option.label.clone(),
        };
        v_flex()
            .gap_2()
            .child(radios)
            .children(requires_notes.then(|| {
                div()
                    .text_color(tokens.muted)
                    .child("Open Decisions to answer this option with notes.")
            }))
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
                    .children((!requires_notes).then(|| {
                        main_action("answer-decision-question", IconName::Check, label).on_click(
                            cx.listener(move |this, _, _, cx| {
                                this.answer(version, answer.clone(), cx)
                            }),
                        )
                    }))
                    .child(
                        action_button("reject-decision-question", Intent::Neutral, None, "Reject")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.answer(version, DecisionReview::Reject, cx)
                            })),
                    )
                    .child(open),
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
