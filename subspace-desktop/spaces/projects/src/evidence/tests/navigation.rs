mod back_failures;

use std::{cell::RefCell, rc::Rc};

use gpui_kit::{
    AppContext as _, Entity, TestAppContext, VisualTestContext, point, px, test::TestWindowExt as _,
};
use serde_json::Value;
use subspace_api_client::{documents::DocumentContent, project_evidence::ProjectEvidenceRead};
use subspace_framework::{
    contracts::issues::{CurrentScope, IssueScope},
    dashboard::{
        Dashboard, DashboardEvent,
        contracts::{self, BoardContracts, Declaration},
        icon_button::IconButtonSize,
    },
};

use super::{Filters, Read, complete, finish_pages, group, hold_read, page, row};
use crate::{
    ProjectSection, Projects,
    view::{
        scroll_state,
        tests::{Page, choose, narrow, reachable, settle},
    },
};

#[gpui_kit::test]
fn issue_row_and_screenshot_open_the_issue_and_return_to_the_same_filters(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let calls = Rc::new(RefCell::new(Vec::new()));
    let scope = attach_issues(view);
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
        board.projects = Some(Ok(vec![board.visible_record().unwrap().project.clone()]));
        board.evidence.filters = Filters::parse("none", "completed").unwrap();
        board
            .evidence
            .seed_for_test(page(group("all", Value::Null), vec![row(2, "all", 1)]));
        cx.notify();
        let calls = calls.clone();
        cx.subscribe(&cx.entity(), move |_, _, event, _| {
            if let DashboardEvent::Navigate(navigation) = event {
                calls.borrow_mut().push((
                    navigation.url.clone(),
                    navigation.origin.as_ref().unwrap().key.clone(),
                ));
            }
        })
        .detach();
    });
    settle(view);
    for id in [
        "project-evidence-issue:TST-2",
        "project-evidence-image:image-2-0",
    ] {
        view.update(|window, cx| window.click(id, cx));
    }
    assert_eq!(calls.borrow().len(), 2);
    for (url, key) in calls.borrow().iter() {
        assert_eq!(
            scope
                .read_with(view, |scope, _| scope.navigation_identifier(url))
                .as_deref(),
            Some("TST-2")
        );
        view.update(|window, cx| {
            board.update(cx, |board, cx| {
                board.section = ProjectSection::Overview;
                assert!(board.return_to(key, window, cx));
                assert!(board.section == ProjectSection::Evidence);
                assert!(board.evidence.filters == Filters::parse("none", "completed").unwrap());
                assert!(key.ends_with(":issue-2"));
                board.evidence.pending = None;
            })
        });
    }
}

#[gpui_kit::test]
fn back_waits_for_refresh_and_reveals_the_row_where_it_moved(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let key = open_second_page_issue(&board, view);
    board.update(view, |board, cx| {
        board.section = ProjectSection::Overview;
        board.documents.reader = Some(document());
        assert!(board.return_to_evidence(&key, cx));
        assert!(board.documents.reader.is_none());
        hold_read(board, Read::Refresh(2), cx);
    });
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-row:TST-12").is_some());
        assert_eq!(board.read(cx).evidence.scroll.offset().y, px(0.));
    });
    board.update(view, |board, cx| {
        let mut first = first_page();
        let mut second = second_page();
        std::mem::swap(&mut first.items[7], &mut second.items[0]);
        finish_pages(board, [first, second], cx);
    });
    assert_second_page_row_in_view(&board, view);
}

#[gpui_kit::test]
fn back_drops_the_target_and_stays_at_the_top_when_the_issue_is_gone(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let key = open_second_page_issue(&board, view);
    board.update(view, |board, cx| {
        board.section = ProjectSection::Overview;
        assert!(board.return_to_evidence(&key, cx));
        hold_read(board, Read::Refresh(2), cx);
    });
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-row:TST-12").is_some());
        assert!(board.read(cx).evidence.anchor.is_some());
        assert_eq!(board.read(cx).evidence.scroll.offset().y, px(0.));
    });
    board.update(view, |board, cx| {
        let second = page(
            group("all", Value::Null),
            (13..23).map(|id| row(id, "all", 0)).collect(),
        );
        finish_pages(board, [first_page(), second], cx);
    });
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-row:TST-12").is_none());
        assert!(board.read(cx).evidence.anchor.is_none());
        assert_eq!(board.read(cx).evidence.scroll.offset().y, px(0.));
    });
}

#[gpui_kit::test]
fn back_reloads_the_original_filters_and_waits_for_the_second_page(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let key = open_second_page_issue(&board, view);
    board.update(view, |board, cx| {
        board.filter_evidence(Filters::parse("milestone", "open").unwrap(), cx);
        assert!(board.return_to_evidence(&key, cx));
        assert!(board.evidence.filters == Filters::parse("none", "completed").unwrap());
        assert_eq!(
            board.evidence.pending.as_ref().map(|p| &p.read),
            Some(&Read::Refresh(1))
        );
        finish_pages(board, [first_page()], cx);
        let continuation = Read::More("second".into());
        assert_eq!(
            board.evidence.pending.as_ref().map(|p| &p.read),
            Some(&continuation)
        );
        hold_read(board, continuation, cx);
    });
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-row:TST-12").is_none());
        assert_eq!(board.read(cx).evidence.scroll.offset().y, px(0.));
        board.update(cx, |board, cx| {
            finish_pages(board, [second_page()], cx);
        });
    });
    assert_second_page_row_in_view(&board, view);
}

#[gpui_kit::test]
fn toolbar_evidence_closes_the_document_reader_and_uses_its_own_scroll(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        board.documents.reader = Some(document());
        board.evidence.seed_for_test(first_page());
        cx.notify();
    });
    settle(view);
    assert_eq!(
        board.read_with(view, |board, _| scroll_state(board).0),
        "project-document-reader-scroll"
    );
    let hidden = reachable(
        "workspace-toolbar-leading",
        &[("Project evidence", "Project evidence")],
        view,
    );
    if hidden.is_empty() {
        view.update(|window, cx| window.click("Project evidence", cx));
    } else {
        choose("Project evidence", view);
    }
    settle(view);
    view.update(|_, cx| {
        let board = board.read(cx);
        assert!(board.documents.reader.is_none());
        let (id, scroll) = scroll_state(board);
        assert_eq!(id, "project-evidence-scroll");
        assert!(std::ptr::eq(scroll, &board.evidence.scroll));
    });
}

fn document() -> DocumentContent {
    DocumentContent {
        issue_id: None,
        title: "Fixture notes".into(),
        content: "Project content".into(),
        revision: 1,
    }
}

fn first_page() -> subspace_api_client::project_evidence::ProjectEvidence {
    let mut first = page(
        group("all", Value::Null),
        (2..12).map(|id| row(id, "all", 0)).collect(),
    );
    first.next_cursor = Some("second".into());
    first
}

fn second_page() -> subspace_api_client::project_evidence::ProjectEvidence {
    page(
        group("all", Value::Null),
        (12..22).map(|id| row(id, "all", 0)).collect(),
    )
}

fn open_second_page_issue(board: &Entity<Projects>, view: &mut VisualTestContext) -> String {
    let _scope = attach_issues(view);
    let key = Rc::new(RefCell::new(None));
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
        board.projects = Some(Ok(vec![board.visible_record().unwrap().project.clone()]));
        board.evidence.filters = Filters::parse("none", "completed").unwrap();
        board.evidence.seed_for_test(first_page());
        complete(
            board,
            Read::More("second".into()),
            Ok(ProjectEvidenceRead::Page(second_page())),
            cx,
        );
        let key = key.clone();
        cx.subscribe(&cx.entity(), move |_, _, event, _| {
            if let DashboardEvent::Navigate(navigation) = event {
                *key.borrow_mut() = Some(navigation.origin.as_ref().unwrap().key.to_string());
            }
        })
        .detach();
    });
    scroll_to_second_page_row(board, view);
    assert_second_page_row_in_view(board, view);
    view.update(|window, cx| window.click("project-evidence-issue:TST-12", cx));
    key.take().expect("issue opened on the second page")
}

fn scroll_to_second_page_row(board: &Entity<Projects>, view: &mut VisualTestContext) {
    settle(view);
    view.update(|window, cx| {
        let row = window.find("project-evidence-row:TST-12").bounds();
        board.update(cx, |board, cx| {
            let scroll = &board.evidence.scroll;
            let y = scroll.bounds().top() - row.top();
            assert!(y < px(-300.));
            scroll.set_offset(point(px(0.), y));
            cx.notify();
        });
    });
}

fn assert_second_page_row_in_view(board: &Entity<Projects>, view: &mut VisualTestContext) {
    settle(view);
    view.update(|window, cx| {
        window.simulate_next_frame(cx);
    });
    settle(view);
    view.update(|window, cx| {
        let row = window.find("project-evidence-row:TST-12").bounds();
        let scroll = &board.read(cx).evidence.scroll;
        assert!(scroll.offset().y < px(-300.));
        assert!(
            (scroll.bounds().top() - row.top()).abs() <= px(1.),
            "{row:?} in {:?}",
            scroll.bounds()
        );
    });
}

fn attach_issues(view: &mut VisualTestContext) -> gpui_kit::Entity<IssueScope> {
    const RESPONDS: BoardContracts =
        BoardContracts::new(&[Declaration::responds::<CurrentScope>()]);
    view.update(|_, cx| {
        contracts::install(
            vec![(Projects::ID, Projects::contracts()), ("issues", RESPONDS)],
            cx,
        );
        let scope = cx.new(|_| {
            IssueScope::new("fixture", "Fixture", "https://example.com/api")
                .with_project_keys(["TST"])
        });
        contracts::respond(
            "issues",
            &scope,
            |scope, _: &CurrentScope, _| Some(scope.clone()),
            cx,
        )
        .unwrap();
        scope
    })
}
