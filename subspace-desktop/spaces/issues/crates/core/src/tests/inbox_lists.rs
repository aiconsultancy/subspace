//! The Inbox's selection, the rows it keeps while they are read, and what
//! an empty list says.

use super::tests::{notification, order};
use super::{Chip, InboxFilter, Rows, Selection, Shown};

#[test]
fn a_click_selects_one_row_and_command_click_builds_a_selection() {
    let order = order(&["a", "b", "c", "d"]);
    let mut selection = Selection::default();
    selection.select("b");
    assert!(!selection.checking());
    assert_eq!(selection.chosen(&order), ["b"]);
    selection.toggle("d");
    assert!(selection.checking());
    assert_eq!(selection.chosen(&order), ["b", "d"], "the single row joins");
    selection.toggle("b");
    assert_eq!(selection.chosen(&order), ["d"]);
    selection.toggle("d");
    assert!(
        selection.is_empty(),
        "taking out the last row selects nothing"
    );
    selection.select("a");
    selection.select("c");
    assert_eq!(selection.chosen(&order), ["c"]);
}

#[test]
fn shift_selects_a_run_from_the_anchor_and_the_keys_extend_it() {
    let order = order(&["a", "b", "c", "d", "e"]);
    let mut selection = Selection::default();
    selection.select("b");
    selection.extend("d", &order);
    assert_eq!(selection.chosen(&order), ["b", "c", "d"]);
    selection.extend("a", &order);
    assert_eq!(
        selection.chosen(&order),
        ["a", "b"],
        "the run turns at the anchor"
    );
    selection.step_extend(true, &order);
    assert_eq!(selection.chosen(&order), ["b"]);
    selection.step_extend(true, &order);
    assert_eq!(selection.chosen(&order), ["b", "c"]);
    selection.extend("missing", &order);
    assert_eq!(
        selection.focus(),
        Some("missing"),
        "a row not listed is selected alone"
    );
    assert!(selection.chosen(&order).is_empty());
}

#[test]
fn the_keys_move_a_single_selection_and_stop_at_the_ends() {
    let order = order(&["a", "b", "c"]);
    let mut selection = Selection::default();
    assert_eq!(selection.step(true, &order).as_deref(), Some("a"));
    assert_eq!(selection.step(true, &order).as_deref(), Some("b"));
    assert_eq!(selection.step(false, &order).as_deref(), Some("a"));
    assert_eq!(selection.step(false, &order).as_deref(), Some("a"));
    selection.clear();
    assert_eq!(selection.step(false, &order).as_deref(), Some("c"));
    assert_eq!(selection.step(true, &order).as_deref(), Some("c"));
    assert_eq!(Selection::default().step(true, &[]), None);
}

#[test]
fn escape_clears_the_checked_rows_then_the_single_selection() {
    let order = order(&["a", "b"]);
    let mut selection = Selection::default();
    selection.select("a");
    selection.toggle("b");
    assert!(selection.escape());
    assert!(selection.is_empty());
    selection.select("a");
    assert!(selection.escape());
    assert!(!selection.escape(), "nothing left for Esc");
    selection.step(true, &order);
    assert_eq!(
        selection.focus(),
        Some("b"),
        "the keys go on from the last row chosen"
    );
}

#[test]
fn rows_no_longer_listed_leave_the_selection() {
    let mut selection = Selection::default();
    selection.select("a");
    selection.toggle("b");
    selection.toggle("c");
    selection.retain(&order(&["a", "c"]));
    assert_eq!(selection.chosen(&order(&["a", "b", "c"])), ["a", "c"]);
    selection.select("b");
    selection.retain(&order(&["a"]));
    assert!(selection.is_empty());
}

#[test]
fn new_filters_keep_no_row_read_under_the_old_ones() {
    let mut rows = Rows::default();
    let at = "2026-12-10T08:00:00Z";
    rows.start(vec![notification("n-1", "mentioned", "human", at, false)]);
    rows.mark(&order(&["n-1"]), true);
    rows.change_filters();
    // A read for the new filters that does not list the row drops it.
    rows.refresh(vec![notification(
        "n-2",
        "issueCommentAdded",
        "agent",
        at,
        false,
    )]);
    assert_eq!(rows.ids(), ["n-2"]);
}

#[test]
fn a_row_read_in_unread_stays_until_the_filters_change() {
    let mut rows = Rows::default();
    rows.start(vec![
        notification("n-1", "mentioned", "human", "2026-12-10T08:00:00Z", false),
        notification(
            "n-2",
            "issueCommentAdded",
            "agent",
            "2026-12-10T07:00:00Z",
            false,
        ),
    ]);
    rows.mark(&order(&["n-1"]), true);
    assert!(rows.get("n-1").is_some_and(|row| row.is_read));
    // The service no longer lists the row as unread; a refresh keeps it.
    rows.refresh(vec![
        notification(
            "n-3",
            "issueAssigned",
            "agent",
            "2026-12-10T09:00:00Z",
            false,
        ),
        notification(
            "n-2",
            "issueCommentAdded",
            "agent",
            "2026-12-10T07:00:00Z",
            false,
        ),
    ]);
    assert_eq!(rows.ids(), ["n-3", "n-1", "n-2"]);
    assert!(rows.get("n-1").is_some_and(|row| row.is_read));
    rows.start(vec![notification(
        "n-2",
        "issueCommentAdded",
        "agent",
        "2026-12-10T07:00:00Z",
        false,
    )]);
    assert_eq!(rows.ids(), ["n-2"], "new filters keep nothing");
}

#[test]
fn a_row_marked_unread_again_follows_the_service() {
    let mut rows = Rows::default();
    rows.start(vec![notification(
        "n-1",
        "mentioned",
        "human",
        "2026-12-10T08:00:00Z",
        false,
    )]);
    rows.mark(&order(&["n-1"]), true);
    rows.mark(&order(&["n-1"]), false);
    rows.refresh(Vec::new());
    assert!(
        rows.is_empty(),
        "an unread row the service no longer lists goes"
    );
}

#[test]
fn a_kept_row_takes_its_read_state_from_the_service_when_listed() {
    let mut rows = Rows::default();
    let at = "2026-12-10T08:00:00Z";
    rows.start(vec![notification("n-1", "mentioned", "human", at, false)]);
    rows.mark(&order(&["n-1"]), true);
    // Marked unread elsewhere: All lists it again, unread.
    rows.refresh(vec![notification("n-1", "mentioned", "human", at, false)]);
    assert_eq!(rows.ids(), ["n-1"]);
    assert!(rows.get("n-1").is_some_and(|row| !row.is_read));
}

#[test]
fn rows_at_the_same_time_keep_the_services_order_by_id() {
    let mut rows = Rows::default();
    let at = "2026-12-10T08:00:00Z";
    rows.start(vec![
        notification("n-b", "mentioned", "human", at, false),
        notification("n-a", "mentioned", "human", at, false),
        notification("n-c", "mentioned", "human", "2026-12-10T09:00:00Z", false),
    ]);
    assert_eq!(rows.ids(), ["n-c", "n-a", "n-b"]);
}

#[test]
fn show_more_adds_rows_once_in_order() {
    let mut rows = Rows::default();
    rows.start(vec![notification(
        "n-2",
        "mentioned",
        "human",
        "2026-12-10T08:00:00Z",
        false,
    )]);
    rows.append(vec![
        notification("n-2", "mentioned", "human", "2026-12-10T08:00:00Z", false),
        notification(
            "n-1",
            "issueAssigned",
            "agent",
            "2026-12-09T08:00:00Z",
            true,
        ),
    ]);
    assert_eq!(rows.ids(), ["n-2", "n-1"]);
}

#[test]
fn mark_read_for_every_match_takes_rows_from_unread_and_undo_puts_them_back() {
    let mut rows = Rows::default();
    rows.start(vec![
        notification("n-1", "mentioned", "human", "2026-12-10T08:00:00Z", false),
        notification(
            "n-2",
            "issueCommentAdded",
            "agent",
            "2026-12-10T07:00:00Z",
            false,
        ),
    ]);
    let marked = rows.mark_all(order(&["n-1", "n-9"]), true);
    assert_eq!(rows.ids(), ["n-2"]);
    assert_eq!(
        marked.ids(),
        ["n-1", "n-9"],
        "Undo covers rows not listed too"
    );
    rows.undo(marked);
    assert_eq!(rows.ids(), ["n-1", "n-2"]);
    assert!(rows.items().iter().all(|row| !row.is_read));
}

#[test]
fn mark_read_for_every_match_in_all_turns_rows_read_in_place() {
    let mut rows = Rows::default();
    rows.start(vec![notification(
        "n-1",
        "mentioned",
        "human",
        "2026-12-10T08:00:00Z",
        false,
    )]);
    let marked = rows.mark_all(order(&["n-1"]), false);
    assert!(rows.get("n-1").is_some_and(|row| row.is_read));
    rows.undo(marked);
    assert!(rows.get("n-1").is_some_and(|row| !row.is_read));
}

#[test]
fn while_rows_are_chosen_the_keys_move_only_the_focus() {
    let order = order(&["a", "b", "c"]);
    let mut selection = Selection::default();
    selection.select("a");
    selection.toggle("b");
    assert_eq!(selection.step(true, &order).as_deref(), Some("c"));
    assert_eq!(selection.focus(), Some("c"));
    assert_eq!(selection.chosen(&order), ["a", "b"]);
    selection.toggle("c");
    assert_eq!(selection.chosen(&order), ["a", "b", "c"]);
}

#[test]
fn an_empty_list_says_why_and_offers_clear_filters_only_when_all_lists_nothing() {
    let mut filter = InboxFilter::default();
    assert_eq!(filter.empty().title, "You\u{2019}re all caught up");
    assert!(!filter.empty().clear);
    filter.toggle(Chip::Comments);
    assert!(filter.empty().hint.starts_with("Nothing unread matches"));
    filter.shown = Shown::All;
    assert_eq!(filter.empty().title, "No matching notifications");
    assert!(filter.empty().clear);
    filter.chips.clear();
    assert_eq!(filter.empty().title, "No notifications yet");
}

#[test]
fn the_single_rows_own_check_box_keeps_it_as_the_first_of_several() {
    let order = order(&["a", "b"]);
    let mut selection = Selection::default();
    selection.select("a");
    selection.toggle("a");
    assert!(selection.checking());
    assert_eq!(selection.chosen(&order), ["a"]);
    selection.toggle("a");
    assert!(selection.is_empty());
}
