//! The records the Inbox's rows are about: a record that failed to read is
//! read again, and after a gap in the update stream every record is read
//! again in place, until a read lands.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;
use serde_json::json;

use super::inbox::{DECISION_COMMENT, answer, opened, toasts};
use super::inbox_sync::{requested, settle_watch};
use super::offline::{Offline, board_with_hub, offline_with, settle_board, settle_with};
use super::{press, render};
use crate::Issues;
use crate::inbox::{Record, Target};

const ISSUE: &str = "/api/v1/issues/issue-1";
const CHANGED: &str = "Changed while the stream was down";

/// The issue's summary as the Inbox last read it.
fn summary(board: &Issues) -> Option<&str> {
    match board.inbox.records.get(&Target::Issue("issue-1".into()))? {
        Record::Issue(issue) => issue.fields.summary.as_deref(),
        Record::Decision(_) | Record::Document(_) => None,
    }
}

/// The fixture, whose notifications answer as they first did, and whose
/// issue answers as `phase` says: 0 as first read, 1 with a server error,
/// once, then 2 with a summary changed meanwhile.
fn changing(phase: Arc<AtomicUsize>) -> Offline {
    let first = Mutex::new(None);
    offline_with(move |request| {
        let route = request.path.split('?').next();
        if request.method == "GET" && route == Some("/api/v1/notifications") {
            let mut first = first.lock().unwrap();
            let list = first.get_or_insert_with(|| answer(&request.method, &request.path));
            return list.as_ref().map(|value| (200, value.to_string()));
        }
        let mut value = answer(&request.method, &request.path)?;
        if route == Some(ISSUE) {
            match phase.load(Ordering::SeqCst) {
                0 => {}
                1 => {
                    phase.store(2, Ordering::SeqCst);
                    return Some((500, "{}".into()));
                }
                _ => value["summary"] = json!(CHANGED),
            }
        }
        Some((200, value.to_string()))
    })
}

#[gpui_kit::test]
fn a_gap_in_the_stream_reads_every_record_again_until_a_read_lands(cx: &mut TestAppContext) {
    let phase = Arc::new(AtomicUsize::new(0));
    let offline = changing(phase.clone());
    let (board, cx) = opened(&offline, cx);
    cx.executor().allow_parking();
    let before = requested(&offline, "GET", ISSUE);
    // The issue changed while the stream was down; its notifications did not.
    phase.store(1, Ordering::SeqCst);
    let hub = cx.update(|_, cx| board.read(cx).inbox.hub());
    hub.expect("the Inbox's hub").announce_scope_for_test();
    settle_watch(&board, cx, |_| requested(&offline, "GET", ISSUE) > before);
    // The read failed: the record read before still shows, and the list's
    // next reads try again although nothing in the list changed.
    let kept = |board: &Issues| {
        board
            .inbox
            .records
            .get(&Target::Issue("issue-1".into()))
            .is_some()
    };
    assert!(cx.update(|_, cx| kept(board.read(cx))));
    let follow = |board: &mut Issues, cx: &mut gpui_kit::Context<Issues>| {
        if !board.inbox.loading {
            board.follow_inbox(cx);
        }
    };
    settle_with(&board, cx, follow, |board| summary(board) == Some(CHANGED));
}

#[gpui_kit::test]
fn a_decision_that_failed_to_read_is_read_again_and_opening_it_says_so(cx: &mut TestAppContext) {
    let reads = Arc::new(AtomicUsize::new(0));
    let offline = offline_with(move |request| {
        let decision = request.path == "/api/v1/decisions/decision-1";
        if decision && reads.fetch_add(1, Ordering::SeqCst) == 0 {
            return Some((500, "{}".into()));
        }
        answer(&request.method, &request.path).map(|value| (200, value.to_string()))
    });
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| {
        board.is_ready() && board.inbox.counts.is_some()
    });
    press(cx, "i");
    let decision = Target::Decision("decision-1".into());
    settle_board(&board, cx, |board| board.inbox.records.failed(&decision));
    render(cx);
    let (seen, _subscription) = toasts(&board, cx);
    cx.update(|window, cx| window.double_click(DECISION_COMMENT, cx));
    let text = seen.borrow().last().map(|toast| toast.text.to_string());
    assert_eq!(
        text.as_deref(),
        Some("Reading the decision. Open it again in a moment.")
    );
    settle_board(&board, cx, |board| {
        board.inbox.records.get(&decision).is_some()
    });
}
