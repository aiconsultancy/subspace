use std::{cell::RefCell, rc::Rc, time::Duration};

use gpui_kit::{Context, TestAppContext, test::TestWindowExt as _};
use serde_json::Value;
use subspace_api_client::project_evidence::{ProjectEvidence, ProjectEvidenceRead};
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::{Filters, Read, complete, group, page, row};
use crate::{
    Projects, Tab,
    evidence::PageResponse,
    requests::ProjectScope,
    view::tests::{Page, narrow, settle},
};

const DELAY: Duration = Duration::from_secs(1);

#[gpui_kit::test]
fn refresh_commits_two_pages_together_when_totals_change(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let (first, second) = two_pages(4, 9);
    let mut replies = [first, second].into_iter();
    let requests = Rc::new(RefCell::new(Vec::new()));
    board.update(view, |board, cx| {
        seed_two_pages(board, cx);
        let executor = cx.background_executor().clone();
        let requests = requests.clone();
        refresh(board, cx, move |cursor| {
            let delay = cursor.is_some().then(|| executor.timer(DELAY));
            requests.borrow_mut().push(cursor);
            let page = replies.next().expect("only two pages needed");
            executor.spawn(async move {
                if let Some(delay) = delay {
                    delay.await;
                }
                Ok(ProjectEvidenceRead::Page(page))
            })
        });
    });
    settle(view);
    assert_eq!(*requests.borrow(), [None, Some("second".into())]);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-row:TST-2").is_some());
        assert!(window.try_find("project-evidence-row:TST-3").is_some());
        assert!(window.try_find("project-evidence-row:TST-4").is_none());
        assert_eq!(board.read(cx).evidence_summary().unwrap().entries, 2);
    });

    view.executor().advance_clock(DELAY);
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-row:TST-2").is_none());
        assert!(window.try_find("project-evidence-row:TST-4").is_some());
        assert!(window.try_find("project-evidence-row:TST-5").is_some());
        let board = board.read(cx);
        assert_eq!(board.evidence.pages.as_ref().unwrap().page_count(), 2);
        assert_eq!(board.evidence_summary().unwrap().entries, 9);
    });
}

#[gpui_kit::test]
fn switching_filters_during_page_one_stops_the_old_refresh(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let requests = Rc::new(RefCell::new(Vec::new()));
    let (first, _) = two_pages(4, 9);
    board.update(view, |board, cx| {
        seed_two_pages(board, cx);
        let executor = cx.background_executor().clone();
        let requests = requests.clone();
        refresh(board, cx, move |cursor| {
            requests.borrow_mut().push(cursor);
            let page = first.clone();
            let delay = executor.timer(DELAY);
            executor.spawn(async move {
                delay.await;
                Ok(ProjectEvidenceRead::Page(page))
            })
        });
    });
    settle(view);
    assert_eq!(*requests.borrow(), [None]);
    board.update(view, |board, cx| {
        assert!(board.evidence.pending.is_some());
        board.filter_evidence(Filters::parse("none", "open").unwrap(), cx);
        assert_eq!(
            board.evidence.pending.as_ref().unwrap().read,
            Read::Refresh(1)
        );
    });
    view.executor().advance_clock(DELAY);
    settle(view);
    assert_eq!(*requests.borrow(), [None]);
    view.update(|window, _| {
        assert!(window.try_find("project-evidence-row:TST-4").is_none());
    });
}

fn refresh<F: Future<Output = PageResponse> + 'static>(
    board: &mut Projects,
    cx: &mut Context<Projects>,
    fetch: impl FnMut(Option<String>) -> F + 'static,
) {
    board.refresh_evidence(cx);
    let read = board.evidence.pending.take().unwrap().read;
    assert_eq!(read, Read::Refresh(2));
    let scope = ProjectScope::selected(board).unwrap();
    board.spawn_evidence_read(read, scope, fetch, cx);
}

fn seed_two_pages(board: &mut Projects, cx: &mut Context<Projects>) {
    let (first, second) = two_pages(2, 2);
    board.tab = Tab::Evidence;
    board.evidence.seed_for_test(first);
    complete(
        board,
        Read::More("second".into()),
        Ok(ProjectEvidenceRead::Page(second)),
        cx,
    );
}

fn two_pages(start: usize, total: u32) -> (ProjectEvidence, ProjectEvidence) {
    let mut first = page(group("all", Value::Null), vec![row(start, "all", 0)]);
    first.summary.entries = total;
    first.summary.issues_with_evidence = total;
    first.groups[0].issues_with_evidence = total;
    first.groups[0].issues_total = total;
    let mut second = first.clone();
    second.items = page(group("all", Value::Null), vec![row(start + 1, "all", 0)]).items;
    first.next_cursor = Some("second".into());
    (first, second)
}
