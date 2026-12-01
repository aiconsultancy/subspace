use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{AnyElement, Context, Div, IntoElement as _, ParentElement as _, Styled as _, div};
use subspace_api_client::model::{HumanApprovalItem, IssueDetail};
use subspace_framework::contracts::decisions::{OpenDecision, link};
use subspace_framework::dashboard::{
    BoardNavigation, DashboardEvent, Tokens,
    action::{Intent, action_button},
    contracts::MessageKey,
    workspace,
};
use subspace_framework::lucide::IconName;

use crate::Issues;

pub(super) fn render(
    issue: &IssueDetail,
    tokens: &Tokens,
    cx: &Context<Issues>,
) -> Option<AnyElement> {
    let approval = issue.human_approval.as_ref()?;
    let heading = workspace::section("Human approval", cx);
    let design_help = (!approval.all_met && approval.frontend_design_required).then(|| {
        div()
            .text_color(tokens.muted)
            .child("Frontend work requires an approved current design with a screenshot.")
    });
    Some(
        heading
            .child(
                v_flex()
                    .gap_2()
                    .children(design_help)
                    .children(approval.items.iter().map(|item| row(item, tokens, cx))),
            )
            .into_any_element(),
    )
}

fn row(item: &HumanApprovalItem, tokens: &Tokens, cx: &Context<Issues>) -> Div {
    let label = match item.status.as_str() {
        "approved" => "Approved",
        "changesRequested" => "Changes requested",
        "proposed" => "Awaiting human approval",
        _ => "Awaiting agent submission",
    };
    let navigation = item.decision_reference.as_deref().and_then(link);
    h_flex()
        .min_w_0()
        .flex_wrap()
        .justify_between()
        .gap_2()
        .child(
            v_flex().min_w_0().child(item.title.clone()).child(
                div()
                    .text_color(tokens.muted)
                    .child(format!("Revision {} · {label}", item.revision)),
            ),
        )
        .children(navigation.map(|url| {
            action_button(
                format!("issue-open-approval:{}", item.document_id),
                Intent::Neutral,
                Some(IconName::Scale),
                "Open decision",
            )
            .on_click(cx.listener(move |_, _, _, cx| {
                cx.emit(DashboardEvent::Navigate(BoardNavigation {
                    responder: MessageKey::request::<OpenDecision>(),
                    url: url.clone().into(),
                    origin: None,
                }));
            }))
        }))
}
