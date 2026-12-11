use chrono::{DateTime, FixedOffset, Utc};
use serde_json::json;
use subspace_api_client::model::{Notification, NotificationFrom, NotificationType, UnreadCounts};

use std::collections::BTreeSet;

use super::{Chip, Counts, Day, InboxFilter, Line, chip_of, lines, long_time, time_label};

pub(super) fn at(text: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(text)
        .map(|time| time.with_timezone(&Utc))
        .unwrap()
}

/// Thursday 10 December 2026, 09:00 in a zone an hour ahead of UTC.
pub(super) fn now() -> DateTime<FixedOffset> {
    DateTime::parse_from_rfc3339("2026-12-10T09:00:00+01:00").unwrap()
}

pub(super) fn notification(
    id: &str,
    kind: &str,
    actor: &str,
    created: &str,
    read: bool,
) -> Notification {
    serde_json::from_value(json!({
        "id": id,
        "type": kind,
        "title": "Draft the release checklist",
        "body": "Grace Fixture mentioned you.",
        "isRead": read,
        "createdAt": created,
        "actorKind": actor,
    }))
    .unwrap()
}

fn counts() -> Counts {
    Counts::new(
        serde_json::from_value::<UnreadCounts>(json!({
            "total": 13,
            "groups": [
                {"type": "issueCommentAdded", "from": "agents", "count": 5},
                {"type": "issueCommentAdded", "from": "people", "count": 2},
                {"type": "issueAssigned", "from": "agents", "count": 1},
                {"type": "issueStateChanged", "from": "agents", "count": 3},
                {"type": "decisionCommentAdded", "from": "people", "count": 1},
                {"type": "issueArchived", "from": "agents", "count": 1},
            ],
        }))
        .unwrap(),
    )
}

pub(super) fn order(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| (*id).to_owned()).collect()
}

#[test]
fn every_type_has_a_chip_and_an_unknown_type_has_none() {
    let chips: Vec<_> = NotificationType::ALL
        .into_iter()
        .map(|kind| chip_of(Some(kind)))
        .collect();
    assert!(chips.iter().all(Option::is_some));
    assert_eq!(
        chip_of(Some(NotificationType::IssueAssigned)),
        Some(Chip::MentionsAndAssignments)
    );
    assert_eq!(
        chip_of(Some(NotificationType::DecisionAnswerChanged)),
        Some(Chip::Decisions)
    );
    assert_eq!(chip_of(None), None);
}

#[test]
fn the_request_names_the_chips_types_and_no_chip_means_every_type() {
    let mut filter = InboxFilter::default();
    assert!(filter.request().types.is_empty());
    filter.toggle(Chip::Decisions);
    filter.toggle(Chip::MentionsAndAssignments);
    filter.from = Some(NotificationFrom::People);
    let request = filter.request();
    assert_eq!(
        request.types,
        [
            NotificationType::Mentioned,
            NotificationType::IssueAssigned,
            NotificationType::DecisionAnswerChanged,
            NotificationType::DecisionCommentAdded,
        ]
    );
    assert_eq!(request.from, Some(NotificationFrom::People));
    filter.toggle(Chip::Decisions);
    assert_eq!(filter.chips.len(), 1, "a second press takes the chip away");
}

#[test]
fn an_unknown_type_shows_until_a_chip_is_chosen() {
    let mut filter = InboxFilter::default();
    assert!(filter.matches(None, NotificationFrom::Agents));
    filter.toggle(Chip::Comments);
    assert!(!filter.matches(None, NotificationFrom::Agents));
    assert!(filter.matches(
        Some(NotificationType::IssueCommentAdded),
        NotificationFrom::Agents
    ));
}

#[test]
fn the_badge_counts_important_unread_and_an_agents_comment_alone_never_raises_it() {
    let counts = counts();
    assert_eq!(counts.total(), 13);
    // People's comments (2), the agent's assignment (1), a person's decision comment (1).
    assert_eq!(counts.important(), 4);
    assert!(counts.mention_waiting());
    let agents_comments = Counts::new(
        serde_json::from_value(json!({
            "total": 5,
            "groups": [{"type": "issueCommentAdded", "from": "agents", "count": 5}],
        }))
        .unwrap(),
    );
    assert_eq!(agents_comments.important(), 0);
    assert!(!agents_comments.mention_waiting());
}

#[test]
fn chips_count_under_the_other_filters_and_mark_read_covers_what_the_filters_match() {
    let counts = counts();
    let mut filter = InboxFilter::default();
    assert_eq!(counts.chip(Chip::Comments, &filter), 7);
    assert_eq!(counts.matching(&filter), 13);
    filter.from = Some(NotificationFrom::Agents);
    assert_eq!(counts.chip(Chip::Comments, &filter), 5);
    filter.toggle(Chip::Comments);
    filter.toggle(Chip::StateChanges);
    assert_eq!(
        counts.chip(Chip::Comments, &filter),
        5,
        "a chip's count ignores the other chips"
    );
    assert_eq!(counts.matching(&filter), 8);
    filter.important = true;
    assert_eq!(counts.matching(&filter), 0);
    filter.chips.clear();
    assert_eq!(counts.matching(&filter), 1, "the agent's assignment");
}

#[test]
fn days_follow_the_readers_zone_and_weeks_start_on_monday() {
    let now = now();
    assert_eq!(Day::of(at("2026-12-10T07:30:00Z"), &now), Day::Today);
    assert_eq!(
        Day::of(at("2026-12-09T23:30:00Z"), &now),
        Day::Today,
        "after midnight here"
    );
    assert_eq!(Day::of(at("2026-12-09T12:00:00Z"), &now), Day::Yesterday);
    assert_eq!(
        Day::of(at("2026-12-07T08:00:00Z"), &now),
        Day::EarlierThisWeek,
        "Monday"
    );
    assert_eq!(
        Day::of(at("2026-12-06T08:00:00Z"), &now),
        Day::LastWeek,
        "Sunday"
    );
    assert_eq!(Day::of(at("2026-11-30T08:00:00Z"), &now), Day::LastWeek);
    assert_eq!(Day::of(at("2026-11-29T08:00:00Z"), &now), Day::Earlier);
    assert_eq!(
        Day::of(at("2026-12-11T08:00:00Z"), &now),
        Day::Today,
        "ahead of the clock"
    );
    let monday = DateTime::parse_from_rfc3339("2026-12-07T09:00:00+01:00").unwrap();
    assert_eq!(Day::of(at("2026-12-06T08:00:00Z"), &monday), Day::Yesterday);
}

#[test]
fn rows_sorted_newest_first_fall_under_day_headings_and_a_folded_day_hides_its_rows() {
    let times = [
        "2026-12-10T08:00:00Z",
        "2026-12-10T07:00:00Z",
        "2026-12-09T08:00:00Z",
        "2026-12-02T08:00:00Z",
        "2026-11-01T08:00:00Z",
    ]
    .map(at);
    let heading = |day, count| Line::Day { day, count };
    assert_eq!(
        lines(&times, &BTreeSet::new(), &now()),
        [
            heading(Day::Today, 2),
            Line::Row(0),
            Line::Row(1),
            heading(Day::Yesterday, 1),
            Line::Row(2),
            heading(Day::LastWeek, 1),
            Line::Row(3),
            heading(Day::Earlier, 1),
            Line::Row(4),
        ]
    );
    let folded = BTreeSet::from([Day::Today]);
    assert_eq!(
        lines(&times, &folded, &now())[..3],
        [
            heading(Day::Today, 2),
            heading(Day::Yesterday, 1),
            Line::Row(2)
        ]
    );
    assert!(lines(&[], &folded, &now()).is_empty());
}

#[test]
fn important_only_matches_mentions_assignments_and_people_never_an_agents_comment() {
    let mut filter = InboxFilter {
        important: true,
        ..InboxFilter::default()
    };
    let comment = Some(NotificationType::IssueCommentAdded);
    assert!(!filter.matches(comment, NotificationFrom::Agents));
    assert!(filter.matches(comment, NotificationFrom::People));
    assert!(filter.matches(Some(NotificationType::Mentioned), NotificationFrom::Agents));
    filter.important = false;
    assert!(filter.matches(comment, NotificationFrom::Agents));
}

#[test]
fn a_rows_time_is_the_clock_for_today_and_yesterday_and_the_date_before() {
    let now = now();
    assert_eq!(time_label(at("2026-12-10T07:41:00Z"), &now), "08:41");
    assert_eq!(time_label(at("2026-12-09T20:05:00Z"), &now), "21:05");
    assert_eq!(time_label(at("2026-11-28T10:00:00Z"), &now), "28 Nov");
    assert_eq!(
        long_time(at("2026-12-10T07:41:00Z"), &now),
        "Today at 08:41"
    );
    assert_eq!(
        long_time(at("2026-12-09T20:05:00Z"), &now),
        "Yesterday at 21:05"
    );
    assert_eq!(
        long_time(at("2026-12-08T13:12:00Z"), &now),
        "Tue 8 Dec at 14:12"
    );
}
