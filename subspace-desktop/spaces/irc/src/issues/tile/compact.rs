//! An issue's tile under the message that keeps it: the issue glyph and key,
//! the title, then one line of what the tracker says (Ready for agents,
//! Tracker, the state, who it is with and when it is due) and, for a
//! tracker with sub-items, its progress. Only what the summary carries is
//! shown, and a missing fact leaves no gap.

use chrono::{DateTime, NaiveDate, Utc};
use gpui_kit::component::{Icon, h_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::rems;
use gpui_kit::{
    AnyElement, App, Div, IntoElement as _, ParentElement as _, SharedString, Styled as _, div,
};
use subspace_framework::contracts::issues::IssueSummary;
use subspace_framework::dashboard::avatar::{self, AgentIcons, AgentRank, FleetUniverse};
use subspace_framework::dashboard::density::REFERENCE_REM;
use subspace_framework::dashboard::panel::IconName;
use subspace_framework::dashboard::{Tokens, Tone};

use super::{activity, facts};
use crate::tiles::{self, Lead, Slot};

/// What separates the facts on the second line.
const SEPARATOR: &str = " · ";
/// How narrow an assignee may get on a full line before the line clips:
/// room for the icon and a few letters.
const ASSIGNEE_MIN_REM: f32 = 64. / REFERENCE_REM;

/// One fact on an issue tile's second line.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::issues) enum Part {
    /// The issue is marked Ready for agents.
    Ready,
    Text(String),
    /// Who it is with: its assignee, with an agent's rank when it has one
    /// the agent icon can show, or else its owner, never with an icon. The
    /// name is untrusted, so it is the part that gives way on a full line.
    Assignee {
        name: String,
        rank: Option<AgentRank>,
    },
}

/// What an issue tile's second line says, in order: Ready for agents,
/// Tracker, Archived, the state, the assignee (or else the owner), and the
/// due date relative to `today`.
pub(in crate::issues) fn parts(summary: &IssueSummary, today: NaiveDate) -> Vec<Part> {
    let mut parts = Vec::new();
    if summary.ready_for_agents() == Some(true) {
        parts.push(Part::Ready);
    }
    if summary.tracker {
        parts.push(Part::Text("Tracker".into()));
    }
    if summary.archived {
        parts.push(Part::Text("Archived".into()));
    }
    parts.push(Part::Text(summary.state.name.clone()));
    parts.extend(person(summary));
    parts.extend(
        summary
            .due_date()
            .and_then(|due| activity::due(due, today))
            .map(|due| Part::Text(due.replacen("Due", "due", 1))),
    );
    parts
}

/// The assignee, or the owner when nobody is assigned.
fn person(summary: &IssueSummary) -> Option<Part> {
    match &summary.assignee {
        Some(name) => Some(Part::Assignee {
            name: name.clone(),
            rank: rank(summary),
        }),
        None => summary.owner().map(|owner| Part::Assignee {
            name: owner.name.clone(),
            rank: None,
        }),
    }
}

/// An agent assignee's rank for its icon. People have none.
fn rank(summary: &IssueSummary) -> Option<AgentRank> {
    facts::is_agent(summary)
        .then(|| facts::agent_rank(summary))
        .flatten()
}

/// The rank an assignee's icon shows in `universe`: Space draws crew as
/// people, without one; the other universes give them their role's glyph,
/// as the member list does.
fn icon_rank(rank: AgentRank, universe: FleetUniverse) -> Option<AgentRank> {
    (rank != AgentRank::Crew || universe != FleetUniverse::Space).then_some(rank)
}

/// `done of total` and its spoken form, for a tracker with sub-items; none
/// for an issue the tracker does not flag as a tracker, whatever it counts.
pub(in crate::issues) fn progress(summary: &IssueSummary) -> Option<(u32, u32, String)> {
    summary
        .progress()
        .filter(|_| summary.tracker)
        .filter(|progress| progress.total > 0)
        .map(|progress| {
            let words = format!("{} of {}", progress.done, progress.total);
            (progress.done, progress.total, words)
        })
}

/// The tile's content, read at `now` with the app's Icons setting.
pub(in crate::issues) fn tile(
    summary: &IssueSummary,
    (now, icons): (DateTime<Utc>, AgentIcons),
    tokens: &Tokens,
    cx: &App,
) -> Div {
    let parts = parts(summary, now.date_naive());
    let (_, tone) = crate::issues::tooltip::state_glyph(summary.state.kind);
    let slot = Slot {
        lead: Lead {
            mark: Some(
                Icon::from(IconName::ListChecks)
                    .size(tokens.secondary_size())
                    .text_color(tokens.tone(tone))
                    .into_any_element(),
            ),
            key: summary.identifier.clone(),
        },
        title: summary.title.clone().into(),
        meta: meta(
            &summary.identifier,
            &parts,
            (icons, FleetUniverse::current(cx)),
            tokens,
        ),
        trailing: meter(summary, tokens),
    };
    tiles::tile(slot, tokens, cx)
}

fn meter(summary: &IssueSummary, tokens: &Tokens) -> Option<AnyElement> {
    progress(summary).map(|(done, total, words)| {
        let spoken = format!("{words} done");
        let id = SharedString::from(format!("issue-tile-progress:{}", summary.identifier));
        tiles::meter(id, (done, total), (words, spoken), Tone::Green, tokens)
    })
}

/// The second line: each part, separated by a middle dot.
fn meta(
    identifier: &str,
    parts: &[Part],
    icons: (AgentIcons, FleetUniverse),
    tokens: &Tokens,
) -> AnyElement {
    h_flex()
        .min_w_0()
        .children(parts.iter().enumerate().map(|(index, part)| {
            let separator = (index > 0).then_some(SEPARATOR);
            // Only the person (the assignee, or else the owner) gives way
            // when the line is full, so the state and the due date stay
            // whole.
            let shrinks = matches!(part, Part::Assignee { .. });
            h_flex()
                .when(!shrinks, |part| part.flex_shrink_0())
                .children(separator)
                .child(part_element(identifier, part, icons, tokens))
        }))
        .into_any_element()
}

fn part_element(
    identifier: &str,
    part: &Part,
    (icons, universe): (AgentIcons, FleetUniverse),
    tokens: &Tokens,
) -> AnyElement {
    match part {
        Part::Ready => div()
            .text_color(tokens.accent)
            .child("Ready for agents")
            .into_any_element(),
        Part::Text(text) => div().child(text.clone()).into_any_element(),
        Part::Assignee { name, rank } => h_flex()
            .min_w(rems(ASSIGNEE_MIN_REM))
            .overflow_hidden()
            .gap_1()
            .children(
                rank.and_then(|rank| icon_rank(rank, universe))
                    .and_then(|rank| agent_icon(identifier, name, rank, icons)),
            )
            .child(div().min_w_0().text_ellipsis().child(name.clone()))
            .into_any_element(),
    }
}

/// An agent assignee's icon as the Icons setting asks: none while off.
fn agent_icon(
    identifier: &str,
    name: &str,
    rank: AgentRank,
    icons: AgentIcons,
) -> Option<AnyElement> {
    let face = avatar::agent(
        SharedString::from(format!("issue-tile-agent:{identifier}")),
        rank,
        name.to_owned(),
    )
    .small();
    avatar::agent_icon(face, icons).map(|icon| icon.into_any_element())
}

#[cfg(test)]
mod tests {
    use chrono::NaiveDate;
    use subspace_framework::contracts::issues::{
        IssuePerson, IssueProgress, IssueState, IssueSummary, StateType,
    };
    use subspace_framework::dashboard::avatar::AgentRank;

    use super::{Part, parts, progress};

    fn issue() -> IssueSummary {
        IssueSummary::new(
            "NAV-1",
            "Render star chart tiles off the UI thread",
            "https://example.test/NAV-1",
            IssueState::new("In progress", StateType::Started),
        )
    }

    fn today() -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 11, 16).expect("a date")
    }

    fn text(value: &str) -> Part {
        Part::Text(value.to_owned())
    }

    #[test]
    fn a_bare_issue_says_only_its_state() {
        assert_eq!(parts(&issue(), today()), [text("In progress")]);
        assert_eq!(progress(&issue()), None, "no progress, no meter");
    }

    #[test]
    fn a_full_issue_says_ready_tracker_state_assignee_and_due_in_order() {
        let issue = issue()
            .with_markers(true, false)
            .with_ready_for_agents(Some(true))
            .with_assignee(Some("aurora-lark"))
            .with_assignee_kind(Some("agent"))
            .with_assignee_rank(Some("captain"))
            .with_due_date(Some("2026-11-18"))
            .with_progress(Some(IssueProgress::new(1, 2)));
        assert_eq!(
            parts(&issue, today()),
            [
                Part::Ready,
                text("Tracker"),
                text("In progress"),
                Part::Assignee {
                    name: "aurora-lark".into(),
                    rank: Some(AgentRank::Captain),
                },
                text("due Wed"),
            ]
        );
        assert_eq!(progress(&issue), Some((1, 2, "1 of 2".into())));
        let mut plain = issue.clone();
        plain.tracker = false;
        assert_eq!(progress(&plain), None, "only a tracker shows a meter");
    }

    #[test]
    fn the_owner_stands_in_for_a_missing_assignee() {
        let owner = IssuePerson::new("owner", "Rosa Fixture", "human");
        let issue = issue().with_owner(Some(owner));
        assert_eq!(
            parts(&issue, today()),
            [
                text("In progress"),
                Part::Assignee {
                    name: "Rosa Fixture".into(),
                    rank: None
                }
            ],
            "the owner gives way with an ellipsis, as an assignee does"
        );
    }

    #[test]
    fn crew_have_an_icon_outside_the_space_universe() {
        use super::icon_rank;
        use subspace_framework::dashboard::avatar::FleetUniverse;
        assert_eq!(icon_rank(AgentRank::Crew, FleetUniverse::Space), None);
        assert_eq!(
            icon_rank(AgentRank::Crew, FleetUniverse::Movies),
            Some(AgentRank::Crew)
        );
        assert_eq!(
            icon_rank(AgentRank::Crew, FleetUniverse::Business),
            Some(AgentRank::Crew)
        );
        assert_eq!(
            icon_rank(AgentRank::Captain, FleetUniverse::Space),
            Some(AgentRank::Captain)
        );
    }

    #[test]
    fn only_agents_have_an_icon_rank() {
        let assigned = |kind: &str, rank: Option<&str>| {
            let issue = issue()
                .with_assignee(Some("nav"))
                .with_assignee_kind(Some(kind))
                .with_assignee_rank(rank);
            match &parts(&issue, today())[1] {
                Part::Assignee { rank, .. } => *rank,
                other => panic!("an assignee, not {other:?}"),
            }
        };
        assert_eq!(
            assigned("agent", Some("rearAdmiral")),
            Some(AgentRank::RearAdmiral)
        );
        assert_eq!(assigned("agent", Some("crew")), Some(AgentRank::Crew));
        assert_eq!(
            assigned("human", Some("captain")),
            None,
            "a person has no agent icon"
        );
    }

    #[test]
    fn not_ready_an_empty_tracker_and_a_bad_date_leave_no_gap() {
        let issue = issue()
            .with_ready_for_agents(Some(false))
            .with_due_date(Some("next week"))
            .with_progress(Some(IssueProgress::new(0, 0)));
        assert_eq!(parts(&issue, today()), [text("In progress")]);
        assert_eq!(progress(&issue), None);
    }
}
