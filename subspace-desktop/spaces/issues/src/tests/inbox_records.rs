//! The records the Inbox's rows are about: a record that failed to read is
//! read again, and after a gap in the update stream every record is read
//! again in place, until a read lands.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use serde_json::json;
use subspace_api_client::model::{IssueDetail, IssueSubscription, Notification};

use super::inbox::{DECISION_COMMENT, answer, notification, opened, toasts};
use super::inbox_sync::{requested, settle_watch};
use super::offline::{Offline, board_with_hub, offline_with, settle_board, settle_with};
use super::{press, render};
use crate::Issues;
use crate::inbox::{Record, Records, Target};

const ISSUES: &str = "/api/v1/issues/issue-";
const ISSUE: &str = "/api/v1/issues/issue-1";
const SUBSCRIPTION: &str = "/api/v1/issues/issue-7/subscription";
const SEVENTH: &str = "issues-inbox-row:n-7";
const GRACE: (&str, &str) = ("user-grace", "human");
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

/// Ten notifications, each about an issue of its own whose identifier it
/// carries, as the API sends them now. The issues have moved since: all
/// answer as SUB-1, to their old keys too, as the API does.
fn named() -> Offline {
    named_in(Arc::new(Mutex::new("SUB")))
}

/// The same, whose list names the project that `project` holds.
fn named_in(project: Arc<Mutex<&'static str>>) -> Offline {
    offline_with(move |request| {
        let route = request.path.split('?').next().unwrap_or_default();
        let value = if route == "/api/v1/notifications" {
            let about = |row: i64| {
                let about = json!({
                    "issueId": format!("issue-{row}"),
                    "recordIdentifier": format!("{}-{row}", project.lock().unwrap()),
                });
                notification(&format!("n-{row}"), "mentioned", GRACE, row + 1, about)
            };
            json!({"items": (0..10).map(about).collect::<Vec<_>>(), "nextCursor": null})
        } else if request.method == "PUT" && route == SUBSCRIPTION {
            json!({"issueId": "issue-7", "subscribed": false, "explicitChoice": true})
        } else if route.starts_with(ISSUES) || route == "/api/v1/issues/SUB-7" {
            answer("GET", ISSUE)?
        } else {
            answer(&request.method, &request.path)?
        };
        Some((200, value.to_string()))
    })
}

fn is_read(row: usize) -> impl Fn(&Issues) -> bool {
    let target = Target::Issue(format!("issue-{row}"));
    move |board| board.inbox.records.get(&target).is_some()
}

/// The Inbox of [`named`], once it has read what it shows first.
fn listed<'a>(
    offline: &Offline,
    cx: &'a mut TestAppContext,
) -> (Entity<Issues>, &'a mut VisualTestContext) {
    let (board, cx) = board_with_hub(offline, cx);
    settle_board(&board, cx, |board| {
        board.is_ready() && board.inbox.counts.is_some()
    });
    press(cx, "i");
    // `j` selects the first row; the inspector has its record by then.
    settle_board(&board, cx, |board| {
        !board.inbox.actors.is_empty() && (0..3).all(|row| is_read(row)(board))
    });
    render(cx);
    (board, cx)
}

fn label(row: &'static str, cx: &mut VisualTestContext) -> String {
    render(cx);
    cx.update(|window, _| window.find(row).label().unwrap_or_default().to_owned())
}

fn refresh(offline: &Offline, board: &Entity<Issues>, cx: &mut VisualTestContext) {
    let before = requested(offline, "GET", "/api/v1/notifications");
    board.update(cx, |board, cx| board.refresh_inbox(cx));
    settle_board(board, cx, |board| {
        requested(offline, "GET", "/api/v1/notifications") > before && !board.inbox.loading
    });
}

#[gpui_kit::test]
fn a_row_keeps_the_key_of_its_record_until_the_list_brings_a_newer_one(cx: &mut TestAppContext) {
    let project = Arc::new(Mutex::new("SUB"));
    let offline = named_in(project.clone());
    let (board, cx) = listed(&offline, cx);
    cx.update(|window, cx| window.hover(SEVENTH, cx));
    settle_board(&board, cx, is_read(7));
    cx.update(|window, cx| window.hover("issues-inbox-row:n-0", cx));
    assert!(label(SEVENTH, cx).starts_with("SUB-1, "));
    // Away from the focus and the pointer the record is not read again.
    refresh(&offline, &board, cx);
    assert!(label(SEVENTH, cx).starts_with("SUB-1, "));
    *project.lock().unwrap() = "OPS";
    refresh(&offline, &board, cx);
    assert!(label(SEVENTH, cx).starts_with("OPS-7, "));
    assert_eq!(requested(&offline, "GET", "/api/v1/issues/issue-7"), 1);
}

#[gpui_kit::test]
fn a_refresh_reads_the_only_checked_row_with_the_focus_elsewhere(cx: &mut TestAppContext) {
    let offline = named();
    let (board, cx) = listed(&offline, cx);
    for key in ["j", "x", "j", "j", "j"] {
        press(cx, key);
    }
    settle_board(&board, cx, is_read(4));
    cx.update(|_, cx| {
        assert_eq!(board.read(cx).chosen_inbox_ids(), ["n-0"]);
        assert_eq!(board.read(cx).inbox.selection.focus(), Some("n-3"));
    });
    let shown = || requested(&offline, "GET", "/api/v1/issues/issue-0");
    let before = shown();
    refresh(&offline, &board, cx);
    settle_board(&board, cx, |_| shown() > before);
    assert_eq!(shown(), before + 1);
}

#[gpui_kit::test]
fn an_answer_from_before_the_list_named_a_newer_key_is_not_used(cx: &mut TestAppContext) {
    let project = Arc::new(Mutex::new("SUB"));
    let offline = named_in(project.clone());
    let (board, cx) = listed(&offline, cx);
    // The test holds the answer to a read that it starts itself.
    let old: IssueDetail = serde_json::from_value(answer("GET", ISSUE).unwrap()).unwrap();
    let held = board.update(cx, |board, _| {
        let row = board.inbox.notification("n-7").cloned();
        board.inbox.records.take_wanted(&row)
    });
    *project.lock().unwrap() = "OPS";
    refresh(&offline, &board, cx);
    board.update(cx, |board, cx| {
        let [target] = held.try_into().unwrap();
        board.records_read(vec![(target, Ok(Record::Issue(Box::new(old))))], cx);
    });
    assert!(label(SEVENTH, cx).starts_with("OPS-7, "));
    assert!(!cx.update(|_, cx| is_read(7)(board.read(cx))));
    // It is still due, so the pointer brings another.
    cx.update(|window, cx| window.hover(SEVENTH, cx));
    settle_board(&board, cx, is_read(7));
}

#[gpui_kit::test]
fn a_refresh_reads_the_row_under_a_resting_pointer_again(cx: &mut TestAppContext) {
    let offline = named();
    let (board, cx) = listed(&offline, cx);
    let reads = || requested(&offline, "GET", "/api/v1/issues/issue-7");
    cx.update(|window, cx| window.hover(SEVENTH, cx));
    settle_board(&board, cx, is_read(7));
    assert_eq!(reads(), 1);
    refresh(&offline, &board, cx);
    settle_board(&board, cx, |_| reads() == 2);
    // Once it has left there is no need.
    cx.update(|window, cx| window.hover("issues-inbox-row:n-0", cx));
    refresh(&offline, &board, cx);
    assert_eq!(reads(), 2);
}

#[test]
fn a_read_from_before_a_follow_does_not_undo_it() {
    let about = json!({"issueId": "issue-1", "recordIdentifier": "SUB-1"});
    let row = notification("n-1", "mentioned", GRACE, 1, about);
    let row: Notification = serde_json::from_value(row).unwrap();
    let old: IssueDetail = serde_json::from_value(answer("GET", ISSUE).unwrap()).unwrap();
    assert!(old.subscription.is_some_and(|now| now.subscribed));
    let mut records = Records::default();
    let wanted = records.take_wanted([&row]);
    records.set_following("issue-1", IssueSubscription::default());
    for target in wanted {
        records.finish(vec![(target, Ok(Record::Issue(Box::new(old.clone()))))]);
    }
    assert_eq!(records.following("issue-1"), Some(false));
}

#[gpui_kit::test]
fn rows_that_carry_their_identifiers_read_a_record_only_when_it_is_needed(cx: &mut TestAppContext) {
    let offline = named();
    let (board, cx) = listed(&offline, cx);
    assert!(label(SEVENTH, cx).starts_with("SUB-7, "));
    // A record that is read knows of a move that the list may have missed.
    assert!(label("issues-inbox-row:n-2", cx).starts_with("SUB-1, "));
    let reads = || {
        let requests = offline.mock.requests();
        let records = requests.iter().filter(|seen| seen.path.starts_with(ISSUES));
        records.count()
    };
    assert_eq!(reads(), 3);
    // Its menu says Follow or Unfollow, which only the record tells.
    cx.update(|window, cx| window.hover(SEVENTH, cx));
    settle_board(&board, cx, is_read(7));
    assert_eq!(reads(), 4);
    press(cx, "j");
    press(cx, "j");
    press(cx, "j");
    settle_board(&board, cx, is_read(3));
}

#[gpui_kit::test]
fn the_first_right_click_offers_to_unfollow_before_the_record_is_read(cx: &mut TestAppContext) {
    let offline = named();
    let (board, cx) = listed(&offline, cx);
    let (said, _subscription) = toasts(&board, cx);
    cx.update(|window, cx| window.right_click(SEVENTH, cx));
    cx.update(|_, cx| assert!(!is_read(7)(board.read(cx)), "the menu came first"));
    render(cx);
    cx.update(|window, cx| {
        let menu = window.within("popup-menu");
        let offers = |item: &usize| {
            let found = menu.try_find(*item);
            found.is_some_and(|item| item.label() == Some("Follow or unfollow SUB-7"))
        };
        let item = (0..12).find(offers).expect("the menu offers it");
        window.within("popup-menu").click(item, cx);
    });
    settle_board(&board, cx, |_| !said.borrow().is_empty());
    let requests = offline.mock.requests();
    let written = requests.iter().find(|seen| seen.method == "PUT").unwrap();
    assert_eq!(written.path, SUBSCRIPTION);
    assert_eq!(written.body, json!({"subscribed": false}).to_string());
    let text = said.borrow()[0].text.to_string();
    assert!(text.starts_with("Unfollowed SUB-"), "{text}");
}

#[gpui_kit::test]
fn an_issue_that_moved_opens_by_its_old_key_and_goes_by_its_new_one(cx: &mut TestAppContext) {
    let offline = named();
    let (board, cx) = listed(&offline, cx);
    board.update(cx, |board, cx| board.open_inbox_item("n-7", cx));
    settle_board(&board, cx, |board| {
        let open = board.issue_view.snapshot.as_ref();
        open.is_some_and(|open| open.detail().is_some())
    });
    cx.update(|_, cx| {
        let open = board.read(cx).issue_view.snapshot.as_ref().unwrap();
        assert_eq!((open.identifier(), open.key()), ("SUB-7", "SUB-1"));
    });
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
