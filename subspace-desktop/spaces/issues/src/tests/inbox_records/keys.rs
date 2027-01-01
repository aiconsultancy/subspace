//! A row goes by its record's key. When the list brings another, a new read of
//! the record decides, in whichever order the answers land.

use std::sync::Mutex;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_api_client::model::IssueDetail;

use super::{ISSUE, Keys, SEVENTH, is_read, keys, label, listed, named_in, refresh};
use crate::Issues;
use crate::inbox::{Record, Target};
use crate::tests::inbox::answer;
use crate::tests::inbox_sync::requested;
use crate::tests::offline::{Offline, settle_board};

/// The issues moved: the list and the records name them anew.
fn moved(keys: &Mutex<Keys>, project: &'static str, record: &'static str) {
    let mut keys = keys.lock().unwrap();
    (keys.project, keys.record) = (project, record);
}

/// How often the record of issue 7 was read.
fn seventh_reads(offline: &Offline) -> usize {
    requested(offline, "GET", "/api/v1/issues/issue-7")
}

/// Reads the record of the seventh row, and takes the pointer away again.
fn read_seventh(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    cx.update(|window, cx| window.hover(SEVENTH, cx));
    settle_board(board, cx, is_read(7));
    cx.update(|window, cx| window.hover("issues-inbox-row:n-0", cx));
}

/// Reads the list again, as an update does.
fn follow(offline: &Offline, board: &Entity<Issues>, cx: &mut VisualTestContext) {
    let before = requested(offline, "GET", "/api/v1/notifications");
    board.update(cx, |board, cx| board.follow_inbox(cx));
    settle_board(board, cx, |board| {
        requested(offline, "GET", "/api/v1/notifications") > before && !board.inbox.loading
    });
}

/// What the rows about issue 7 on both pages show.
fn on_both_pages(board: &Issues) -> [&str; 2] {
    ["n-7", "n-25"].map(|id| {
        let row = board.inbox.notification(id).expect("it is listed");
        board.inbox.records.reference(row)
    })
}

fn show_more(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    board.update(cx, |board, cx| board.show_more_inbox(cx));
    settle_board(board, cx, |board| {
        board.inbox.notification("n-25").is_some()
    });
}

/// Starts a read of the record of issue 7 whose answer the test holds.
fn hold_seventh(board: &Entity<Issues>, cx: &mut VisualTestContext) -> (Target, Record) {
    let held = board.update(cx, |board, _| {
        let row = board.inbox.notification("n-7").cloned();
        board.inbox.records.take_wanted(&row)
    });
    let [target] = held.try_into().unwrap();
    let old: IssueDetail = serde_json::from_value(answer("GET", ISSUE).unwrap()).unwrap();
    (target, Record::Issue(Box::new(old)))
}

/// The held answer lands, and is not used.
fn land_too_late(
    board: &Entity<Issues>,
    (target, old): (Target, Record),
    cx: &mut VisualTestContext,
) {
    board.update(cx, |board, cx| {
        board.records_read(vec![(target, Ok(old))], cx);
        assert!(!is_read(7)(board));
    });
}

#[gpui_kit::test]
fn a_record_is_read_again_when_the_list_names_it_otherwise(cx: &mut TestAppContext) {
    let keys = keys(10);
    let offline = named_in(&keys);
    let (board, cx) = listed(&offline, cx);
    read_seventh(&board, cx);
    // The list still has an old key, and repeats it.
    for _ in 0..2 {
        refresh(&offline, &board, cx);
        follow(&offline, &board, cx);
        assert!(label(SEVENTH, cx).starts_with("SUB-1, "));
    }
    assert_eq!(seventh_reads(&offline), 1);
    // Another key is news, though the row is away from the focus and the
    // pointer. The record says which one holds.
    moved(&keys, "OPS", "OPS-8");
    follow(&offline, &board, cx);
    settle_board(&board, cx, |_| seventh_reads(&offline) == 2);
    settle_board(&board, cx, |board| {
        board.inbox.issue_reference("issue-7") == Some("OPS-8")
    });
    assert!(label(SEVENTH, cx).starts_with("OPS-8, "));
    follow(&offline, &board, cx);
    assert!(label(SEVENTH, cx).starts_with("OPS-8, "));
    assert_eq!(seventh_reads(&offline), 2);
}

#[gpui_kit::test]
fn a_new_key_on_the_next_page_overtakes_a_read_on_its_way(cx: &mut TestAppContext) {
    let keys = keys(25);
    let offline = named_in(&keys);
    let (board, cx) = listed(&offline, cx);
    let held = hold_seventh(&board, cx);
    moved(&keys, "OPS", "OPS-7");
    show_more(&board, cx);
    land_too_late(&board, held, cx);
    settle_board(&board, cx, is_read(7));
    cx.update(|_, cx| assert_eq!(on_both_pages(board.read(cx)), ["OPS-7"; 2]));
    assert_eq!(seventh_reads(&offline), 1);
}

#[gpui_kit::test]
fn a_late_page_with_an_old_key_does_not_rename_a_newer_record(cx: &mut TestAppContext) {
    let keys = keys(25);
    let offline = named_in(&keys);
    let (board, cx) = listed(&offline, cx);
    keys.lock().unwrap().record = "OPS-7";
    read_seventh(&board, cx);
    show_more(&board, cx);
    cx.update(|_, cx| assert_eq!(on_both_pages(board.read(cx)), ["OPS-7"; 2]));
    // Nothing tells that the page is the older one, so the record is asked.
    settle_board(&board, cx, |_| seventh_reads(&offline) == 2);
    for _ in 0..2 {
        follow(&offline, &board, cx);
        cx.update(|_, cx| assert_eq!(on_both_pages(board.read(cx)), ["OPS-7"; 2]));
    }
    assert_eq!(seventh_reads(&offline), 2);
}

#[gpui_kit::test]
fn an_answer_from_before_the_list_named_a_newer_key_is_not_used(cx: &mut TestAppContext) {
    let keys = keys(10);
    let offline = named_in(&keys);
    let (board, cx) = listed(&offline, cx);
    let held = hold_seventh(&board, cx);
    moved(&keys, "OPS", "OPS-7");
    refresh(&offline, &board, cx);
    land_too_late(&board, held, cx);
    assert!(label(SEVENTH, cx).starts_with("OPS-7, "));
    // It is still due, so another read brings it.
    settle_board(&board, cx, is_read(7));
    assert!(label(SEVENTH, cx).starts_with("OPS-7, "));
}
