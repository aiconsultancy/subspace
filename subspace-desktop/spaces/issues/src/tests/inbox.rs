//! The Inbox against a synthetic Subspace API: rows under days, the badge,
//! selection, keys and opening a decision.
//! The fixture serves `inbox_sync` as well.
mod comments;

use std::cell::RefCell;
use std::rc::Rc;

use chrono::{Duration, Local, Timelike as _, Utc};
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, Modifiers, Subscription, TestAppContext, VisualTestContext, px, size};
use serde_json::{Value, json};
use subspace_framework::contracts::decisions::{OpenDecision, comment_link, link};
use subspace_framework::dashboard::contracts::{self, BoardContracts, Declaration};
use subspace_framework::dashboard::{BoardNavigation, Dashboard as _, DashboardEvent, Toast};
use subspace_issues_core::inbox::Chip;

use super::offline::{Offline, board_with_hub, offline_with, settle_board};
use super::{has, press, render};
use crate::Issues;

const DECISIONS: BoardContracts = BoardContracts::new(&[Declaration::responds::<OpenDecision>()]);
pub(super) const DECISION: &str = "D-00001-SUB";
pub(super) const MENTION: &str = "issues-inbox-row:n-1";
pub(super) const AGENT_COMMENT: &str = "issues-inbox-row:n-2";
pub(super) const DECISION_COMMENT: &str = "issues-inbox-row:n-3";

pub(super) fn notification(
    id: &str,
    kind: &str,
    actor: (&str, &str),
    minutes: i64,
    target: Value,
) -> Value {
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
    let mut items = vec![
        notification("n-1", "mentioned", grace, 5, json!({"issueId": "issue-1"})),
        notification(
            "n-2",
            "issueCommentAdded",
            orbit,
            10,
            json!({"issueId": "issue-1"}),
        ),
        notification(
            "n-3",
            "decisionCommentAdded",
            grace,
            15,
            json!({"decisionId": "decision-1"}),
        ),
    ];
    // Keep every row on the current local day, including just after midnight.
    let now = Local::now();
    let available = i64::from(now.time().num_seconds_from_midnight());
    for (index, item) in items.iter_mut().enumerate() {
        let age = ((index as i64 + 1) * 300).min(available * (index as i64 + 1) / 4);
        item["createdAt"] = json!((now - Duration::seconds(age)).to_rfc3339());
    }
    json!({"items": items, "nextCursor": null})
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
pub(super) fn answer(method: &str, path: &str) -> Option<Value> {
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

pub(super) fn fixture() -> Offline {
    offline_with(|request| {
        answer(&request.method, &request.path).map(|value| (200, value.to_string()))
    })
}

/// The board with the Inbox open and its rows' records read.
pub(super) fn opened<'a>(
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

pub(super) fn posted(offline: &Offline, path: &str) -> usize {
    let wanted = format!("/api/v1/notifications/{path}");
    offline
        .mock
        .requests()
        .iter()
        .filter(|request| request.method == "POST" && request.path == wanted)
        .count()
}

pub(super) fn toasts(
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

#[gpui_kit::test]
fn a_click_selects_reads_and_keeps_the_row_until_the_filters_change(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    cx.update(|window, cx| crate::tests::click_id(window, MENTION, cx));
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
    cx.update(|window, cx| crate::tests::click_id_current(window, "issues-inbox-mark-unread", cx));
    settle_board(&board, cx, |_| posted(&offline, "n-1/unread") == 1);
    assert_eq!(
        posted(&offline, "n-2/unread"),
        0,
        "an unread row is left as it is"
    );
    cx.update(|window, cx| crate::tests::click_id(window, "issues-inbox-chip:Comments", cx));
    settle_board(&board, cx, |board| {
        board.inbox.filter.chips.len() == 1 && !board.inbox.loading
    });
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
    cx.update(|w, cx| crate::tests::click_id_current(w, "issues-inbox-types-button", cx));
    render(cx);
    // Options: All types, then Mentions & assignments, State changes, Comments.
    cx.update(|w, cx| crate::tests::click_id_current(w, ("menu-option", 3_usize), cx));
    render(cx);
    cx.update(|w, cx| crate::tests::click_id_current(w, ("menu-option", 4_usize), cx));
    render(cx);
    cx.update(|_, cx| {
        let board = board.read(cx);
        let chosen: Vec<Chip> = board.inbox.filter.chips.iter().copied().collect();
        assert_eq!(chosen, [Chip::Comments, Chip::Decisions]);
        assert!(board.menu.is_some(), "the menu stays open for another pick");
    });
    cx.update(|w, cx| crate::tests::click_id(w, ("menu-option", 0_usize), cx));
    render(cx);
    cx.update(|_, cx| assert!(board.read(cx).inbox.filter.chips.is_empty()));
}

#[gpui_kit::test]
fn a_decision_notification_opens_its_decision(cx: &mut TestAppContext) {
    assert_eq!(decision_navigation(&fixture(), cx), link(DECISION));
}

#[gpui_kit::test]
fn a_decision_notification_opens_its_comment_and_returns_to_the_inbox(cx: &mut TestAppContext) {
    assert_eq!(
        decision_navigation(&comments::comments(), cx),
        comment_link(DECISION, "q")
    );
}

fn decision_navigation(offline: &Offline, cx: &mut TestAppContext) -> Option<String> {
    let (board, cx) = opened(offline, cx);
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
    let origin = navigations.borrow().last().unwrap().origin.clone().unwrap();
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            assert!(board.return_to(&origin.key, window, cx));
            board.reset_inbox(cx);
            assert!(!board.return_to(&origin.key, window, cx));
        });
    });
    opened
}
