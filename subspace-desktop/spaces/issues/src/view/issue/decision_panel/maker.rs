//! The decision's **Made by** fact, led by an agent maker's role mark.

use gpui_kit::component::h_flex;
use gpui_kit::{AnyElement, IntoElement as _, ParentElement as _, SharedString, Styled as _};
use subspace_api_client::model::DecisionDetail;
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::avatar::{self, AgentIcons, FleetUniverse};

use super::super::panel::{fact_row, value};
use crate::decision::words;

/// Who made the decision, an agent maker led by its role mark under the
/// Icons setting.
pub(super) fn made_by(
    detail: &DecisionDetail,
    (universe, icons): (FleetUniverse, AgentIcons),
    tokens: &Tokens,
) -> AnyElement {
    const LABEL: &str = "Made by";
    let text = words::maker(detail, universe);
    let mark = words::maker_mark(detail, universe).and_then(|(rank, name)| {
        avatar::agent_icon(
            avatar::agent("issue-decision-maker", rank, name).small(),
            icons,
        )
    });
    let id = SharedString::from(format!("issue-decision-value:{LABEL}"));
    fact_row(LABEL, text.clone(), "decision", tokens)
        .child(
            h_flex()
                .flex_1()
                .min_w_0()
                .gap_1()
                .children(mark)
                .child(value(id, text, tokens)),
        )
        .into_any_element()
}
