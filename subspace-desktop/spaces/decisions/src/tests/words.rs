use std::time::{Duration, Instant};

use chrono::{Local, NaiveDate, TimeZone as _};
use subspace_api_client::model::{AgentRank, DecisionStatus};

use super::{
    decided_short, decisions, empty, maker_full, maker_kind, maker_mark, maker_short, rank,
    row_label, status, supersession, updated,
};
use crate::fixtures;
use crate::model::{Choice, View};
use subspace_framework::dashboard::avatar::{AgentRank as AvatarRank, FleetUniverse};

fn day(year: i32, month: u32, day: u32) -> NaiveDate {
    NaiveDate::from_ymd_opt(year, month, day).unwrap()
}

#[test]
fn a_maker_is_a_person_s_name_or_an_agent_s_name_and_rank() {
    let people = fixtures::people();
    let agent = fixtures::item("d4");
    assert_eq!(
        maker_short(&agent, &people, Default::default()),
        "aurora-admiral · rear admiral"
    );
    assert_eq!(
        maker_full(&agent, &people, Default::default()),
        "aurora-admiral · rear admiral · fixture-model (agent)"
    );
    assert_eq!(maker_kind(&agent), "Agent");
    let person = fixtures::item("d3");
    assert_eq!(
        maker_short(&person, &people, Default::default()),
        "local-operator"
    );
    assert_eq!(
        maker_full(&person, &people, Default::default()),
        "local-operator"
    );
    assert_eq!(maker_kind(&person), "Person");
    assert_eq!(
        maker_short(&person, &Default::default(), Default::default()),
        "A person"
    );
}

#[test]
fn an_agent_maker_has_its_role_mark_and_crew_have_one_outside_space() {
    let agent = fixtures::item("d4");
    assert_eq!(
        maker_mark(&agent, FleetUniverse::Space),
        Some((AvatarRank::RearAdmiral, "aurora-admiral".to_owned()))
    );
    assert_eq!(
        maker_mark(&fixtures::item("d3"), FleetUniverse::Movies),
        None
    );
    let mut crew = agent.clone();
    crew.made_by_agent_rank = Some(AgentRank::Crew);
    assert_eq!(maker_mark(&crew, FleetUniverse::Space), None);
    assert_eq!(
        maker_mark(&crew, FleetUniverse::Movies).map(|(rank, _)| rank),
        Some(AvatarRank::Crew)
    );
    assert_eq!(
        maker_mark(&crew, FleetUniverse::Business).map(|(rank, _)| rank),
        Some(AvatarRank::Crew)
    );
}

#[test]
fn ranks_and_statuses_read_as_words() {
    assert_eq!(
        rank(Some(AgentRank::RearAdmiral), Default::default()),
        Some("rear admiral")
    );
    assert_eq!(
        rank(Some(AgentRank::Crew), Default::default()),
        Some("crew")
    );
    assert_eq!(rank(None, Default::default()), None);
    assert_eq!(status(DecisionStatus::Superseded), "Superseded");
    assert_eq!(status(DecisionStatus::Other), "Unknown status");
}

#[test]
fn a_row_shows_the_year_only_when_it_is_not_this_one() {
    let item = fixtures::item("d2");
    assert_eq!(decided_short(&item, day(2026, 11, 20)), "19 Nov");
    assert_eq!(decided_short(&item, day(2027, 1, 2)), "19 Nov 2026");
}

#[test]
fn an_answered_decision_shows_the_day_it_was_answered() {
    let mut item = fixtures::item("d2");
    let today = day(2026, 12, 27);
    let answered = Local.with_ymd_and_hms(2026, 12, 27, 12, 0, 0).unwrap();
    item.answered_at = Some(answered.to_rfc3339());
    assert_eq!(decided_short(&item, today), "27 Dec");
    assert_eq!(
        super::page_date(&item, today),
        "Decided on 27 December 2026"
    );
    assert_eq!(
        super::date_fact(&item),
        ("Decided on", "27 December 2026".to_owned())
    );
    item.answered_at = None;
    assert_eq!(
        super::page_date(&item, today),
        "Decided on 19 November 2026"
    );
}

#[test]
fn a_row_marks_both_directions_of_supersession() {
    assert_eq!(
        supersession(&fixtures::item("d2")).as_deref(),
        Some("supersedes")
    );
    assert_eq!(
        supersession(&fixtures::item("d6")).as_deref(),
        Some("superseded")
    );
    assert_eq!(supersession(&fixtures::item("d3")), None);
}

#[test]
fn a_row_is_named_with_every_fact_its_lanes_show() {
    assert_eq!(
        row_label(
            &fixtures::item("d2"),
            &fixtures::people(),
            Default::default()
        ),
        "Read the relay position after the correction is applied, Accepted, D-00002-NAV, \
         made by aurora-lark · captain, decided 19 November 2026, supersedes, \
         2 linked issues"
    );
}

#[test]
fn counts_say_when_there_are_more_than_were_read() {
    assert_eq!(decisions(1, false), "1 decision");
    assert_eq!(decisions(8, false), "8 decisions");
    assert_eq!(decisions(1000, true), "1000+ decisions");
}

#[test]
fn the_empty_list_says_what_left_it_empty() {
    assert_eq!(
        empty(&Choice::default(), "relay").0,
        "No decisions match your search"
    );
    let proposed = Choice {
        view: View::Proposed,
        ..Choice::default()
    };
    assert_eq!(empty(&proposed, "").0, "No decisions match these choices");
    assert_eq!(empty(&Choice::default(), "").0, "No decisions yet");
}

#[test]
fn the_read_time_is_said_in_minutes_then_hours() {
    let read_at = Instant::now();
    assert_eq!(updated(read_at, read_at), "updated just now");
    assert_eq!(
        updated(read_at, read_at + Duration::from_secs(120)),
        "updated 2 min ago"
    );
    assert_eq!(
        updated(read_at, read_at + Duration::from_secs(7200)),
        "updated 2 h ago"
    );
}

#[test]
fn proposals_use_their_creation_date_and_permission_instead_of_an_outcome() {
    let mut item = fixtures::item("d1");
    item.status = DecisionStatus::Proposed;
    item.can_answer = Some(true);
    item.decided_on = "2001-01-01".into();
    let date = super::dated(&item).1.unwrap();
    assert_eq!(super::date_fact(&item).0, "Proposed on");
    assert_eq!(
        super::page_date(&item, date),
        "Awaiting your decision · today"
    );
    assert_eq!(
        super::page_date(&item, date + chrono::Days::new(1)),
        "Awaiting your decision · 1 day"
    );
    item.can_answer = Some(false);
    assert_eq!(
        super::page_date(&item, date + chrono::Days::new(2)),
        "Awaiting a decision · 2 days"
    );
    let spoken = row_label(&item, &fixtures::people(), Default::default());
    assert!(spoken.contains("proposed "));
    assert!(!spoken.contains("2001"));
    item.created_at.clear();
    assert_eq!(super::page_date(&item, date), "Awaiting a decision");
    item.status = DecisionStatus::Withdrawn;
    assert_eq!(super::date_fact(&item).0, "Recorded on");
    item.status = DecisionStatus::Accepted;
    assert_eq!(super::page_date(&item, date), "Decided on 1 January 2001");
}

#[test]
fn the_assignment_names_every_reviewer_and_the_rule() {
    let mut item = fixtures::item("d1");
    item.required_approvers = Some(
        serde_json::from_value(serde_json::json!([
            {"userId":"a","displayName":"Ada","available":true,"kind":"human"},
            {"userId":"b","displayName":"Grace","available":true,"kind":"human"}
        ]))
        .unwrap(),
    );
    assert_eq!(
        super::assignment(&item).as_deref(),
        Some("Any can approve: Ada, Grace")
    );
    item.approval_progress = Some(
        serde_json::from_value(serde_json::json!({
            "mode":"all","approvers":["a","b"],"approvedBy":[],"ruleVersion":"v1"
        }))
        .unwrap(),
    );
    assert_eq!(
        super::assignment(&item).as_deref(),
        Some("All must approve: Ada, Grace")
    );
}
