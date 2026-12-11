//! The Inbox against a synthetic Subspace API: rows under days, the badge,
//! selection, Mark N read with its Undo, keys, opening a decision, and a
//! service without an inbox.

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Instant;

use chrono::{Duration, Utc};
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, Modifiers, Subscription, TestAppContext, VisualTestContext, px, size};
use serde_json::{Value, json};
use subspace_framework::contracts::decisions::{OpenDecision, link};
use subspace_framework::dashboard::contracts::{self, BoardContracts, Declaration};
use subspace_framework::dashboard::{BoardNavigation, Dashboard as _, DashboardEvent, Toast};
use subspace_issues_core::inbox::Chip;

use super::offline::{Offline, board_with_hub, fixture_hub, offline_with, settle_board};
use super::{has, press, render};
use crate::Issues;

const DECISIONS: BoardContracts = BoardContracts::new(&[Declaration::responds::<OpenDecision>()]);
const DECISION: &str = "D-00001-SUB";
const MENTION: &str = "issues-inbox-row:n-1";
const AGENT_COMMENT: &str = "issues-inbox-row:n-2";
const DECISION_COMMENT: &str = "issues-inbox-row:n-3";

fn notification(id: &str, kind: &str, actor: (&str, &str), minutes: i64, target: Value) -> Value {
    let mut item = json!({
        "id": id, "type": kind, "title": "Draft the release checklist",
        "body": "Grace Fixture mentioned you.", "isRead": false,
        "createdAt": (Utc::now() - Duration::minutes(minutes)).to_rfc3339(),
        "actorUserId": actor.0, "actorKind": actor.1,
    });
    if let (Some(item), Some(target)) = (item.as_object_mut(), target.as_object()) {
        item.extend(target.clone());
    }
    item
}

fn notifications() -> Value {
    let grace = ("user-grace", "human");
    let orbit = ("user-orbit", "agent");
    json!({"items": [
        notification("n-1", "mentioned", grace, 5, json!({"issueId": "issue-1"})),
        notification("n-2", "issueCommentAdded", orbit, 10, json!({"issueId": "issue-1"})),
        notification("n-3", "decisionCommentAdded", grace, 15, json!({"decisionId": "decision-1"})),
    ], "nextCursor": null})
}

fn counts() -> Value {
    json!({"total": 3, "groups": [
        {"type": "mentioned", "from": "people", "count": 1},
        {"type": "issueCommentAdded", "from": "agents", "count": 1},
        {"type": "decisionCommentAdded", "from": "people", "count": 1},
    ]})
}

fn decision() -> Value {
    json!({"id": "decision-1", "identifier": DECISION, "title": "Ship the inbox", "status": "proposed",
        "decidedOn": "2026-12-01", "projectId": "project-SUB", "projectKey": "SUB",
        "issues": {"items": [], "count": 0}, "tags": [], "madeByType": "human",
        "recordedByUserId": "user-grace", "revisionNumber": 1,
        "createdAt": "2026-12-01T10:00:00Z", "updatedAt": "2026-12-01T10:00:00Z",
        "decision": "Show notifications in Issues.", "context": "", "why": "",
        "implications": "", "alternatives": "", "provenance": {"madeByType": "human"},
        "recordedBy": {"userId": "user-grace", "displayName": "Grace Fixture",
            "available": true, "kind": "human"}})
}

/// What the synthetic API answers for the Inbox's routes.
fn answer(method: &str, path: &str) -> Option<Value> {
    let route = path.split('?').next().unwrap_or(path);
    match (method, route) {
        ("GET", "/api/v1/notifications/unread-counts") => Some(counts()),
        ("GET", "/api/v1/notifications") => Some(notifications()),
        ("GET", "/api/v1/users") => Some(json!({"items": [
            {"id": "user-grace", "displayName": "Grace Fixture", "kind": "human"},
            {"id": "user-orbit", "displayName": "Orbit Fixture", "kind": "agent"},
        ], "nextCursor": null})),
        ("GET", "/api/v1/issues/issue-1") => {
            let mut issue = super::offline::api("/api/v1/issues/SUB-1", &Default::default());
            issue["subscription"] = json!({"subscribed": true});
            Some(issue)
        }
        ("GET", "/api/v1/decisions/decision-1") => Some(decision()),
        ("POST", "/api/v1/notifications/read-all") => Some(json!({"count": 3})),
        ("POST", _) if route.starts_with("/api/v1/notifications/") => Some(notification(
            "n-1",
            "mentioned",
            ("user-grace", "human"),
            5,
            json!({}),
        )),
        _ => None,
    }
}

fn fixture() -> Offline {
    offline_with(|request| {
        answer(&request.method, &request.path).map(|value| (200, value.to_string()))
    })
}

/// The board with the Inbox open and its rows' records read.
fn opened<'a>(
    offline: &Offline,
    cx: &'a mut TestAppContext,
) -> (Entity<Issues>, &'a mut VisualTestContext) {
    let (board, cx) = board_with_hub(offline, cx);
    settle_board(&board, cx, |board| {
        board.is_ready() && board.inbox.counts.is_some()
    });
    press(cx, "i");
    settle_board(&board, cx, |board| {
        let inbox = &board.inbox;
        inbox.rows.items().len() == 3
            && inbox
                .rows
                .items()
                .iter()
                .all(|item| !inbox.records.reference(item).is_empty())
            && !inbox.actors.is_empty()
    });
    render(cx);
    (board, cx)
}

fn posted(offline: &Offline, path: &str) -> usize {
    let wanted = format!("/api/v1/notifications/{path}");
    offline
        .mock
        .requests()
        .iter()
        .filter(|request| request.method == "POST" && request.path == wanted)
        .count()
}

fn toasts(
    board: &Entity<Issues>,
    cx: &mut VisualTestContext,
) -> (Rc<RefCell<Vec<Toast>>>, Subscription) {
    let seen = Rc::new(RefCell::new(Vec::new()));
    let sink = seen.clone();
    let subscription = cx.update(|_, cx| {
        cx.subscribe(board, move |_, event, _| {
            if let DashboardEvent::Toast(toast) = event {
                sink.borrow_mut().push(toast.clone());
            }
        })
    });
    (seen, subscription)
}

#[gpui_kit::test]
fn the_inbox_lists_rows_under_days_and_its_badge_counts_important_unread(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    assert!(has(cx, "issues-nav-view:inbox"));
    assert!(has(cx, "issues-inbox-day:Today"));
    assert!(has(cx, MENTION) && has(cx, AGENT_COMMENT) && has(cx, DECISION_COMMENT));
    let badge = cx.update(|_, cx| board.read(cx).badge(cx));
    assert_eq!(
        badge.as_deref(),
        Some("2"),
        "the agent's comment does not count"
    );
    let row = cx.update(|window, _| window.find(MENTION).label().map(str::to_owned));
    assert_eq!(
        row.as_deref(),
        Some("SUB-1, Draft the release checklist, Grace Fixture mentioned you. Unread.")
    );
    let decision = cx.update(|window, _| window.find(DECISION_COMMENT).label().map(str::to_owned));
    assert!(decision.is_some_and(|label| label.starts_with(DECISION)));
}

/// Runs the Inbox's own watch, as its timer does, while Issues has not shown.
fn settle_watch(
    board: &Entity<Issues>,
    cx: &mut VisualTestContext,
    done: impl Fn(&Issues) -> bool,
) {
    let deadline = Instant::now() + std::time::Duration::from_secs(10);
    loop {
        cx.run_until_parked();
        board.update(cx, |board, cx| board.watch_inbox(cx));
        if cx.update(|_, cx| done(board.read(cx))) {
            return;
        }
        assert!(Instant::now() < deadline, "the Inbox's watch didn't settle");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

fn counted(offline: &Offline) -> usize {
    let requests = offline.mock.requests();
    let counts = requests.iter().filter(|request| {
        request.method == "GET" && request.path == "/api/v1/notifications/unread-counts"
    });
    counts.count()
}

#[gpui_kit::test]
fn the_badge_counts_before_issues_shows_and_starts_again_for_a_new_hub(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = super::mount(cx);
    cx.executor().allow_parking();
    let install = |cx: &mut VisualTestContext| {
        let (hub, address) = fixture_hub(&offline);
        cx.update(|_, cx| crate::link::install(cx, hub, Some(address)));
    };
    install(cx);
    settle_watch(&board, cx, |board| board.inbox.counts.is_some());
    let badge = cx.update(|_, cx| board.read(cx).badge(cx));
    assert_eq!(badge.as_deref(), Some("2"), "Issues has not shown");
    let before = counted(&offline);
    // Another account's hub, as after a sign-in while Issues is hidden.
    install(cx);
    board.update(cx, |board, cx| board.watch_inbox(cx));
    cx.update(|_, cx| assert!(board.read(cx).inbox.counts.is_none(), "the old count goes"));
    settle_watch(&board, cx, |board| board.inbox.counts.is_some());
    assert!(counted(&offline) > before, "the new hub's counts are read");
}

#[gpui_kit::test]
fn a_click_selects_reads_and_keeps_the_row_until_the_filters_change(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    cx.update(|window, cx| window.click(MENTION, cx));
    settle_board(&board, cx, |_| posted(&offline, "n-1/read") == 1);
    render(cx);
    cx.update(|_, cx| {
        let inbox = &board.read(cx).inbox;
        assert_eq!(inbox.selection.focus(), Some("n-1"));
        assert!(inbox.notification("n-1").is_some_and(|item| item.is_read));
    });
    assert!(has(cx, MENTION), "a row read in Unread stays listed");
    assert!(has(cx, "issues-inbox-follow") && has(cx, "issues-inbox-mark-one"));

    cx.update(|window, cx| {
        let command = Modifiers::secondary_key(cx);
        window.click_with_modifiers(AGENT_COMMENT, command, cx);
    });
    render(cx);
    assert!(has(cx, "issues-inbox-mark-unread") && has(cx, "issues-inbox-clear-selection"));
    cx.update(|window, cx| window.click("issues-inbox-mark-unread", cx));
    settle_board(&board, cx, |_| posted(&offline, "n-1/unread") == 1);
    assert_eq!(
        posted(&offline, "n-2/unread"),
        0,
        "an unread row is left as it is"
    );
    cx.update(|window, cx| window.click("issues-inbox-chip:Comments", cx));
    settle_board(&board, cx, |board| {
        board.inbox.filter.chips.len() == 1 && !board.inbox.loading
    });
}

#[gpui_kit::test]
fn mark_n_read_covers_what_the_filters_match_and_undo_restores_it(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    let (seen, _subscription) = toasts(&board, cx);
    cx.update(|window, cx| window.click("issues-inbox-mark", cx));
    settle_board(&board, cx, |board| board.inbox.rows.is_empty());
    assert_eq!(posted(&offline, "read-all"), 1);
    let toast = seen.borrow().last().cloned().unwrap();
    assert_eq!(toast.text.as_ref(), "Marked 3 read.");
    let undo = toast.action.unwrap();
    assert_eq!(undo.label.as_ref(), "Undo");
    cx.update(|window, cx| (undo.run)(window, cx));
    settle_board(&board, cx, |_| posted(&offline, "n-3/unread") == 1);
    cx.update(|_, cx| assert_eq!(board.read(cx).inbox.rows.items().len(), 3));
}

#[gpui_kit::test]
fn the_keys_move_choose_and_read_rows(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    press(cx, "j");
    settle_board(&board, cx, |_| posted(&offline, "n-1/read") == 1);
    press(cx, "x");
    press(cx, "j");
    press(cx, "x");
    cx.update(|_, cx| assert_eq!(board.read(cx).chosen_inbox_ids(), ["n-1", "n-2"]));
    press(cx, "u");
    settle_board(&board, cx, |_| posted(&offline, "n-2/read") == 1);
    press(cx, "escape");
    cx.update(|_, cx| assert!(board.read(cx).inbox.selection.is_empty()));
}

#[gpui_kit::test]
fn a_narrow_pane_folds_the_chips_into_a_types_menu_that_stays_open(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    assert!(
        has(cx, "issues-inbox-chip:Comments"),
        "a wide pane shows the chips"
    );
    cx.simulate_resize(size(px(900.), px(900.)));
    render(cx);
    assert!(!has(cx, "issues-inbox-chip:Comments"), "the chips fold");
    cx.update(|w, cx| w.click("issues-inbox-types-button", cx));
    render(cx);
    // Options: All types, then Mentions & assignments, State changes, Comments.
    cx.update(|w, cx| w.click(("menu-option", 3_usize), cx));
    render(cx);
    cx.update(|w, cx| w.click(("menu-option", 4_usize), cx));
    render(cx);
    cx.update(|_, cx| {
        let board = board.read(cx);
        let chosen: Vec<Chip> = board.inbox.filter.chips.iter().copied().collect();
        assert_eq!(chosen, [Chip::Comments, Chip::Decisions]);
        assert!(board.menu.is_some(), "the menu stays open for another pick");
    });
    cx.update(|w, cx| w.click(("menu-option", 0_usize), cx));
    render(cx);
    cx.update(|_, cx| assert!(board.read(cx).inbox.filter.chips.is_empty()));
}

#[gpui_kit::test]
fn a_decision_notification_opens_its_decision(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    cx.update(|_, cx| {
        contracts::install(
            vec![
                (crate::ID, Issues::contracts()),
                ("fixture-decisions", DECISIONS),
            ],
            cx,
        );
    });
    let navigations: Rc<RefCell<Vec<BoardNavigation>>> = Rc::default();
    let sink = navigations.clone();
    let _subscription = cx.update(|_, cx| {
        cx.subscribe(&board, move |_, event, _| {
            if let DashboardEvent::Navigate(navigation) = event {
                sink.borrow_mut().push(navigation.clone());
            }
        })
    });
    cx.update(|window, cx| window.double_click(DECISION_COMMENT, cx));
    render(cx);
    let opened = navigations
        .borrow()
        .last()
        .map(|navigation| navigation.url.to_string());
    assert_eq!(opened, link(DECISION));
}

#[gpui_kit::test]
fn a_service_without_an_inbox_shows_no_trace_of_it(cx: &mut TestAppContext) {
    let offline = offline_with(|request| {
        request
            .path
            .starts_with("/api/v1/notifications")
            .then(|| (404, "{}".into()))
    });
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| {
        board.is_ready() && !board.inbox.available()
    });
    press(cx, "i");
    render(cx);
    assert!(!has(cx, "issues-nav-view:inbox"));
    assert!(!has(cx, "issues-inbox"));
    assert_eq!(cx.update(|_, cx| board.read(cx).badge(cx)), None);
}
