use std::collections::BTreeMap;

use gpui_kit::component::input::TextareaState;
use gpui_kit::component::radio::{Radio, RadioGroup};
use gpui_kit::{AppContext as _, Context, Entity, ParentElement as _, Styled as _, Window, div};
use subspace_api_client::model::{DecisionChoices, DecisionDetail, DecisionOption};
use subspace_framework::dashboard::Tokens;

use crate::Decisions;

pub(crate) struct Selection {
    pub(super) decision: String,
    pub(super) version: Option<u32>,
    pub(super) option: String,
    pub(super) drafts: BTreeMap<String, Entity<TextareaState>>,
}

pub(super) fn radio_group(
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
        .on_change(cx.listener(move |this, index: &usize, window, cx| {
            if let Some(option) = options.get(*index) {
                select_option(this, (&decision, version), option, window, cx);
            }
        }))
}

fn select_option(
    board: &mut Decisions,
    target: (&str, Option<u32>),
    option: &DecisionOption,
    window: &mut Window,
    cx: &mut Context<Decisions>,
) {
    let (decision, version) = target;
    let selection = board.option_selection.get_or_insert_with(|| Selection {
        decision: decision.into(),
        version,
        option: String::new(),
        drafts: BTreeMap::new(),
    });
    if selection.decision != decision {
        selection.decision = decision.into();
        selection.drafts.clear();
    }
    selection.version = version;
    selection.option.clone_from(&option.id);
    if option.notes.is_some() {
        selection
            .drafts
            .entry(option.id.clone())
            .or_insert_with(|| {
                let input = cx.new(|cx| {
                    TextareaState::new(window, cx).placeholder(
                        option
                            .description
                            .clone()
                            .unwrap_or_else(|| "Add notes for this option".into()),
                    )
                });
                cx.observe(&input, |_, _, cx| cx.notify()).detach();
                input
            });
    }
    cx.notify();
}
