//! Where a double click on a row leads, and back.
use super::*;

#[gpui_kit::test]
fn a_decision_notification_opens_its_decision(cx: &mut TestAppContext) {
    let answering = ("fixture-decisions", DECISIONS);
    assert_eq!(
        opens(&fixture(), DECISION_COMMENT, answering, cx),
        link(DECISION)
    );
}

#[gpui_kit::test]
fn a_decision_notification_opens_its_comment_and_returns_to_the_inbox(cx: &mut TestAppContext) {
    assert_eq!(
        opens(
            &comments::comments(),
            DECISION_COMMENT,
            ("fixture-decisions", DECISIONS),
            cx
        ),
        comment_link(DECISION, "q")
    );
}

/// Where a double click on `row` leads, while a Space answers as `answering`
/// does. Its way back leads to this account's Inbox only.
pub(super) fn opens(
    offline: &Offline,
    row: &'static str,
    answering: (&'static str, BoardContracts),
    cx: &mut TestAppContext,
) -> Option<String> {
    let (board, cx) = opened(offline, cx);
    leads_to(&board, row, answering, cx)
}

fn leads_to(
    board: &Entity<Issues>,
    row: &'static str,
    answering: (&'static str, BoardContracts),
    cx: &mut VisualTestContext,
) -> Option<String> {
    cx.update(|_, cx| {
        contracts::install(vec![(crate::ID, Issues::contracts()), answering], cx);
    });
    let navigation = |event: &DashboardEvent| match event {
        DashboardEvent::Navigate(navigation) => Some(navigation.clone()),
        _ => None,
    };
    let (navigations, _subscription) = emitted(board, navigation, cx);
    cx.update(|window, cx| window.double_click(row, cx));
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

/// Four rows that come with their keys, the decision's last, where nothing
/// reads its record before it is selected.
fn named(comment: Option<&'static str>) -> Offline {
    offline_with(move |request| {
        let mut value = answer(&request.method, &request.path)?;
        if request.path.starts_with("/api/v1/notifications?") {
            let mut rows = value["items"].as_array()?.clone();
            let mut second = rows[0].clone();
            second["id"] = json!("n-4");
            rows.insert(1, second);
            for row in &mut rows {
                row["recordIdentifier"] = json!("SUB-1");
            }
            rows[3]["recordIdentifier"] = json!(DECISION);
            rows[3]["commentId"] = json!(comment);
            value["items"] = rows.into();
        }
        Some((200, value.to_string()))
    })
}

#[gpui_kit::test]
fn a_decision_opens_by_the_rows_own_key_while_its_record_is_being_read(cx: &mut TestAppContext) {
    for (comment, url) in [
        (None, link(DECISION)),
        (Some("q"), comment_link(DECISION, "q")),
    ] {
        let offline = named(comment);
        let (board, cx) = board_with_hub(&offline, cx);
        settle_board(&board, cx, |board| {
            board.is_ready() && board.inbox.counts.is_some()
        });
        press(cx, "i");
        settle_board(&board, cx, |board| {
            board.inbox.rows.items().len() == 4 && !board.inbox.actors.is_empty()
        });
        render(cx);
        cx.update(|_, cx| {
            let inbox = &board.read(cx).inbox;
            let row = inbox.notification("n-3").unwrap();
            assert!(inbox.records.of(row).is_none());
        });
        // The first click asks for the record, and the second opens the row
        // before any answer can land.
        let answering = ("fixture-decisions", DECISIONS);
        assert_eq!(leads_to(&board, DECISION_COMMENT, answering, cx), url);
    }
}
