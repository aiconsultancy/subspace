use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use subspace_api_client::Error;
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::{first_page, open_second_page_issue, second_page};
use crate::{
    evidence::tests::{Filters, Read, assert_visible, finish_read},
    view::tests::{Page, narrow},
};

#[gpui_kit::test]
fn back_stops_on_a_malformed_continuation_and_offers_retry(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let key = open_second_page_issue(&board, view);
    let cursor = Some("second".into());
    board.update(view, |board, cx| {
        board.filter_evidence(Filters::parse("milestone", "open").unwrap(), cx);
        assert!(board.return_to_evidence(&key, cx));
        let mut first = first_page();
        first.items.truncate(1);
        let mut malformed = second_page();
        malformed.items[0].group_key = "missing".into();
        malformed.summary.entries += 1;
        let mut replies = [(None, first), (cursor.clone(), malformed)].into_iter();
        let mut fetch = |requested| {
            let (expected, page) = replies.next().expect("Back needs only two requests");
            assert_eq!(requested, expected);
            Ok(Some(page))
        };
        finish_read(board, &mut fetch, cx);
        finish_read(board, &mut fetch, cx);
        assert!(board.evidence.pending.is_none());
        assert!(matches!(
            board.evidence.error,
            Some((Read::More(_), Error::InvalidResponse))
        ));
    });
    assert_visible("project-evidence-row:TST-2", view);
    assert_visible("project-evidence-error", view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-row:TST-12").is_none());
        window.click("project-evidence-retry", cx);
        assert_eq!(
            board.read(cx).evidence.pending.as_ref().map(|p| &p.read),
            Some(&Read::More(cursor.unwrap()))
        );
    });
}

#[gpui_kit::test]
fn back_shares_one_restart_between_refresh_and_continuation(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let key = open_second_page_issue(&board, view);
    board.update(view, |board, cx| {
        assert!(board.return_to_evidence(&key, cx));
        let first = first_page();
        let mut stale = second_page();
        stale.summary.entries += 1;
        let mut requests = Vec::new();
        let mut replies = [first.clone(), stale.clone(), first, stale].into_iter();
        let mut fetch = |cursor| {
            requests.push(cursor);
            Ok(Some(replies.next().expect("Back can restart only once")))
        };
        finish_read(board, &mut fetch, cx);
        assert_eq!(
            board.evidence.pending.as_ref().map(|p| &p.read),
            Some(&Read::First)
        );
        finish_read(board, &mut fetch, cx);
        finish_read(board, &mut fetch, cx);
        assert_eq!(
            requests,
            [None, Some("second".into()), None, Some("second".into())]
        );
        assert!(board.evidence.pending.is_none());
        assert!(matches!(
            board.evidence.error,
            Some((Read::First, Error::InvalidResponse))
        ));
    });
    assert_visible("project-evidence-row:TST-2", view);
    assert_visible("project-evidence-error", view);
    assert_visible("project-evidence-retry", view);
}
