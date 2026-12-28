use crate::Issues;
use gpui_kit::{
    Context, Div, InteractiveElement as _, ParentElement as _, StatefulInteractiveElement as _,
    Styled as _, TestSupportExt as _, base::TestTextExt as _, div, prelude::FluentBuilder as _,
};
use subspace_api_client::{
    hub::ReadError,
    model::{AgentRank, DecisionEvidenceKind, DecisionListItem, DecisionMakerType, DecisionStatus},
};
use subspace_framework::dashboard::avatar::{AgentRank as AvatarRank, FleetUniverse};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    badge::badge,
    feedback,
};
use subspace_framework::lucide::IconName;
use subspace_issues_core::scope;

pub(crate) fn status(value: DecisionStatus) -> &'static str {
    value.label()
}

pub(crate) fn status_badge(
    value: DecisionStatus,
    tokens: &Tokens,
) -> impl gpui_kit::IntoElement + use<> {
    let color = match value {
        DecisionStatus::Accepted => tokens.green,
        DecisionStatus::Rejected => tokens.red,
        _ => tokens.muted,
    };
    badge(status(value), tokens.surface, color)
        .when(value == DecisionStatus::Superseded, |badge| {
            badge.border_1().border_color(tokens.line)
        })
        .test_text(status(value))
}

pub(crate) fn date(item: &DecisionListItem, spoken: bool) -> String {
    match (item.decision_day(), spoken) {
        (Some(date), true) => date.format("decided %-d %B %Y").to_string(),
        (Some(date), false) => date.format("Decided %-d %b %Y").to_string(),
        (None, true) => "no decided-on date".into(),
        (None, false) => "No decided-on date".into(),
    }
}

fn human_names(item: &DecisionListItem) -> Option<String> {
    let names: Option<Vec<_>> = item
        .human_makers
        .people()
        .iter()
        .map(|maker| {
            let name = maker.display_name.trim();
            (maker.available && maker.kind == "human" && !name.is_empty()).then_some(name)
        })
        .collect();
    names
        .filter(|names| !names.is_empty())
        .map(|names| names.join(", "))
}

pub(crate) fn maker_short(item: &DecisionListItem) -> String {
    match item.made_by_type {
        DecisionMakerType::Agent => item.made_by_agent_name.as_deref().map_or_else(
            || "Made by an agent".into(),
            |name| format!("{name} (agent)"),
        ),
        DecisionMakerType::Human => human_names(item).map_or_else(
            || "Made by a person".into(),
            |name| format!("Made by {name}"),
        ),
        _ => "Maker not recorded".into(),
    }
}

pub(crate) fn maker(item: &DecisionListItem, universe: FleetUniverse) -> String {
    match item.made_by_type {
        DecisionMakerType::Human => return human_names(item).unwrap_or_else(|| "A person".into()),
        DecisionMakerType::Agent => (),
        _ => return "Maker not recorded".into(),
    }
    let rank = agent_rank(item).map(|rank| rank.title_in(universe));
    let name = item.made_by_agent_name.as_deref().unwrap_or("An agent");
    [Some(name), rank, item.made_by_agent_model.as_deref()]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ")
}

/// An agent maker's rank as its avatar knows it.
fn agent_rank(item: &DecisionListItem) -> Option<AvatarRank> {
    match item.made_by_agent_rank? {
        AgentRank::RearAdmiral => Some(AvatarRank::RearAdmiral),
        AgentRank::Captain => Some(AvatarRank::Captain),
        AgentRank::Crew => Some(AvatarRank::Crew),
        _ => None,
    }
}

/// The role mark beside an agent maker's name in `universe`, with the name
/// it speaks: none for a person, nor for crew in Space, where crew read as
/// people.
pub(crate) fn maker_mark(
    item: &DecisionListItem,
    universe: FleetUniverse,
) -> Option<(AvatarRank, String)> {
    if item.made_by_type != DecisionMakerType::Agent {
        return None;
    }
    let rank = agent_rank(item)
        .filter(|rank| *rank != AvatarRank::Crew || universe != FleetUniverse::Space)?;
    let name = item.made_by_agent_name.as_deref().unwrap_or("An agent");
    Some((rank, name.to_owned()))
}

pub(crate) fn evidence(kind: DecisionEvidenceKind) -> &'static str {
    match kind {
        DecisionEvidenceKind::IrcMessage => "IRC message",
        DecisionEvidenceKind::TeamsMessage => "Teams message",
        DecisionEvidenceKind::SubspaceComment => "Subspace comment",
        DecisionEvidenceKind::DocumentOrUrl => "Document or URL",
        DecisionEvidenceKind::Meeting => "Meeting",
        _ => "Other evidence",
    }
}

pub(crate) fn failure(error: &ReadError, fallback: &'static str) -> String {
    match error {
        ReadError::Network => scope::network_message(),
        ReadError::SignInNeeded => scope::sign_in_message().to_owned(),
        _ => fallback.to_owned(),
    }
}

pub(crate) fn offline(tokens: &Tokens, id: &'static str) -> Div {
    notice(tokens, id, "Offline").child(feedback::empty_line(
        tokens,
        format!("{id}-hint"),
        scope::network_message(),
    ))
}

pub(crate) fn notice(
    tokens: &Tokens,
    id: &'static str,
    message: impl Into<gpui_kit::SharedString>,
) -> Div {
    let message = message.into();
    div().child(
        div()
            .id(id)
            .aria_label(message.clone())
            .test_support()
            .child(subspace_framework::dashboard::feedback::empty_line(
                tokens,
                format!("{id}-text"),
                message,
            )),
    )
}

pub(crate) fn retry(
    id: &'static str,
    label: &'static str,
    action: impl Fn(&mut Issues, &mut Context<Issues>) + 'static,
    cx: &mut Context<Issues>,
) -> impl gpui_kit::IntoElement {
    action_button(id, Intent::Neutral, Some(IconName::RotateCw), "Retry")
        .accessibility_label(label)
        .on_click(cx.listener(move |this, _, _, cx| action(this, cx)))
}

#[cfg(test)]
mod tests {
    use super::{DecisionListItem, date, maker, maker_mark, maker_short};
    use chrono::{Local, TimeZone as _};
    use serde_json::json;
    use subspace_framework::dashboard::avatar::{AgentRank as AvatarRank, FleetUniverse};

    #[test]
    fn an_agent_maker_has_its_role_mark_and_crew_have_one_outside_space() {
        let agent = |rank: &str| -> DecisionListItem {
            serde_json::from_value(json!({
                "id":"fixture","title":"Review","status":"proposed","decidedOn":"2026-11-10",
                "projectId":"project","projectKey":"SUB","issues":{"items":[],"count":0},
                "tags":[],"madeByType":"agent","madeByAgentName":"aurora-lark",
                "madeByAgentRank":rank,"recordedByUserId":"recorder","revisionNumber":1,
                "createdAt":"2026-11-18T10:00:00Z","updatedAt":"2026-11-18T10:00:00Z"
            }))
            .unwrap()
        };
        assert_eq!(
            maker_mark(&agent("captain"), FleetUniverse::Space),
            Some((AvatarRank::Captain, "aurora-lark".to_owned()))
        );
        assert_eq!(
            maker(&agent("captain"), FleetUniverse::Movies),
            "aurora-lark · actor"
        );
        assert_eq!(maker_mark(&agent("crew"), FleetUniverse::Space), None);
        assert_eq!(
            maker_mark(&agent("crew"), FleetUniverse::Business).map(|(rank, _)| rank),
            Some(AvatarRank::Crew)
        );
        assert_eq!(
            maker_mark(&agent("crew"), FleetUniverse::Movies).map(|(rank, _)| rank),
            Some(AvatarRank::Crew)
        );
    }

    #[test]
    fn an_answered_decision_shows_the_day_it_was_answered() {
        let mut item: DecisionListItem = serde_json::from_value(json!({
            "id":"fixture","title":"Review","status":"accepted","decidedOn":"2026-12-01",
            "projectId":"project","projectKey":"SUB","issues":{"items":[],"count":0},
            "tags":[],"madeByType":"human","recordedByUserId":"recorder","revisionNumber":2,
            "createdAt":"2026-12-01T10:00:00Z","updatedAt":"2026-12-27T10:00:00Z"
        }))
        .unwrap();
        assert_eq!(date(&item, false), "Decided 1 Dec 2026");
        let answered = Local.with_ymd_and_hms(2026, 12, 27, 12, 0, 0).unwrap();
        item.answered_at = Some(answered.to_rfc3339());
        assert_eq!(date(&item, false), "Decided 27 Dec 2026");
        assert_eq!(date(&item, true), "decided 27 December 2026");
    }

    #[test]
    fn human_maker_labels_use_only_an_available_name() {
        let mut decision = json!({
            "id":"fixture","title":"Review","status":"proposed","decidedOn":"2026-11-10",
            "projectId":"project","projectKey":"SUB","issues":{"items":[],"count":0},
            "tags":[],"madeByType":"human","recordedByUserId":"recorder","revisionNumber":1,
            "createdAt":"2026-11-18T10:00:00Z","updatedAt":"2026-11-18T10:00:00Z"
        });
        for name in [None, Some(" "), Some("Ada Fixture")] {
            if let Some(name) = name {
                decision["madeBy"] = json!({
                    "userId":"maker","displayName":name,"available":true,"kind":"human"
                });
            }
            let item: DecisionListItem = serde_json::from_value(decision.clone()).unwrap();
            let expected = name.filter(|name| !name.trim().is_empty());
            assert_eq!(
                maker(&item, Default::default()),
                expected.unwrap_or("A person")
            );
            assert_eq!(
                maker_short(&item),
                format!("Made by {}", expected.unwrap_or("a person"))
            );
        }
        let ada = decision["madeBy"].clone();
        let grace = json!({"userId":"maker-2","displayName":"Grace Fixture","available":true,"kind":"human"});
        decision["madeBy"] = json!([ada, grace]);
        let joint: DecisionListItem = serde_json::from_value(decision.clone()).unwrap();
        assert_eq!(
            maker(&joint, Default::default()),
            "Ada Fixture, Grace Fixture"
        );
        assert_eq!(maker_short(&joint), "Made by Ada Fixture, Grace Fixture");
        let mut without_summary = decision.clone();
        without_summary["madeBy"] = serde_json::Value::Null;
        let absent: DecisionListItem = serde_json::from_value(without_summary).unwrap();
        assert_eq!(maker(&absent, Default::default()), "A person");
        decision["madeBy"][1]["available"] = json!(false);
        let item: DecisionListItem = serde_json::from_value(decision).unwrap();
        assert_eq!(maker(&item, Default::default()), "A person");
        assert_eq!(maker_short(&item), "Made by a person");
    }
}
