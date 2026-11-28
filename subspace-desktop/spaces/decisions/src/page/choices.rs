//! Option selection on a proposal. Only the existing review path can save it.

use gpui_kit::component::radio::{Radio, RadioGroup};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{AnyElement, Context, IntoElement as _, ParentElement as _, Styled as _, div};
use subspace_api_client::decision_writes::DecisionReview;
use subspace_api_client::model::{DecisionChoices, DecisionDetail};
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::action::{Intent, action_button, main_action};
use subspace_framework::lucide::IconName;

use crate::Decisions;

pub(crate) struct Selection {
    decision: String,
    version: Option<u32>,
    option: String,
}

pub(super) fn render(
    board: &Decisions,
    detail: &DecisionDetail,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> Option<AnyElement> {
    let choices = detail.choices.as_ref()?;
    let selection = board
        .option_selection
        .as_ref()
        .filter(|choice| choice.decision == detail.id && choice.version == detail.version);
    let can_answer = board.review_item().is_some();
    let picked = detail.selected_option_id.as_deref().or_else(|| {
        can_answer
            .then_some(selection)
            .flatten()
            .map(|choice| choice.option.as_str())
    });
    let radios = radio_group(choices, detail, picked, tokens, cx).disabled(!can_answer);
    let actions = can_answer
        .then(|| answer_buttons(choices, detail, picked, cx))
        .flatten();
    Some(
        v_flex()
            .gap_2()
            .child(div().text_color(tokens.fg_strong).child("Options"))
            .child(radios)
            .children(actions)
            .children(
                detail
                    .selected_option()
                    .map(|option| format!("Selected option · {}", option.label)),
            )
            .into_any_element(),
    )
}

fn radio_group(
    choices: &DecisionChoices,
    detail: &DecisionDetail,
    picked: Option<&str>,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> RadioGroup {
    let options = choices.options.clone();
    let decision = detail.id.clone();
    let version = detail.version;
    RadioGroup::vertical(format!("decision-options:{}", detail.id))
        .selected_index(
            choices
                .options
                .iter()
                .position(|option| Some(option.id.as_str()) == picked),
        )
        .children(choices.options.iter().map(|option| {
            let recommended = option.id == choices.recommended_option_id;
            let label = if recommended {
                format!("{} · Recommended", option.label)
            } else {
                option.label.clone()
            };
            Radio::new(option.id.clone())
                .label(label)
                .children(option.description.clone().map(|description| {
                    div()
                        .text_size(tokens.secondary_size())
                        .text_color(tokens.muted)
                        .child(description)
                }))
        }))
        .on_change(cx.listener(move |this, index: &usize, _, cx| {
            if let Some(option) = options.get(*index) {
                this.option_selection = Some(Selection {
                    decision: decision.clone(),
                    version,
                    option: option.id.clone(),
                });
                cx.notify();
            }
        }))
}

fn answer_buttons(
    choices: &DecisionChoices,
    detail: &DecisionDetail,
    picked: Option<&str>,
    cx: &mut Context<Decisions>,
) -> Option<AnyElement> {
    let version = detail.version?;
    let approval_id = detail.id.clone();
    let rejection_id = detail.id.clone();
    let alternate = picked
        .filter(|id| *id != choices.recommended_option_id)
        .and_then(|id| detail.option(id));
    let recommended = detail.option(&choices.recommended_option_id)?;
    let (label, option) = alternate.map_or(("Approve recommendation", recommended), |option| {
        ("Confirm choice", option)
    });
    let review = DecisionReview::Choose {
        id: option.id.clone(),
        label: option.label.clone(),
    };
    Some(
        h_flex()
            .flex_wrap()
            .gap_2()
            .child(
                main_action("decision-confirm-option", IconName::Check, label).on_click(
                    cx.listener(move |board, _, window, cx| {
                        board.review_displayed(&approval_id, version, review.clone(), window, cx)
                    }),
                ),
            )
            .child(
                action_button(
                    "decision-reject-options",
                    Intent::Neutral,
                    Some(IconName::X),
                    "Reject",
                )
                .on_click(cx.listener(move |board, _, window, cx| {
                    board.review_displayed(
                        &rejection_id,
                        version,
                        DecisionReview::Reject,
                        window,
                        cx,
                    )
                })),
            )
            .into_any_element(),
    )
}
