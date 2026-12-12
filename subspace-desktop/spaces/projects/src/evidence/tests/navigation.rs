use std::{cell::RefCell, rc::Rc};

use gpui_kit::{AppContext as _, TestAppContext, VisualTestContext, test::TestWindowExt as _};
use serde_json::Value;
use subspace_framework::{
    contracts::issues::{CurrentScope, IssueScope},
    dashboard::{
        Dashboard, DashboardEvent,
        contracts::{self, BoardContracts, Declaration},
        icon_button::IconButtonSize,
    },
};

use super::{Filters, group, page, row};
use crate::{
    Projects, Tab,
    view::tests::{Page, narrow, settle},
};

#[gpui_kit::test]
fn issue_row_and_screenshot_open_the_issue_and_return_to_the_same_filters(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let calls = Rc::new(RefCell::new(Vec::new()));
    let scope = attach_issues(view);
    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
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
                board.tab = Tab::Overview;
                assert!(board.return_to(key, window, cx));
                assert!(board.tab == Tab::Evidence);
                assert!(board.evidence.filters == Filters::parse("none", "completed").unwrap());
                assert_eq!(board.evidence.restore_scroll, Some(0.));
            })
        });
    }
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
