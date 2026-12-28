//! Moving pages, and archiving them, from their rows.

use gpui_kit::component::select::SelectState;

use super::*;
use crate::documents::tests::toasts;
use crate::editor::Editor;

/// Chooses a place in the open Move dialog.
pub(super) fn put_under(board: &Board, id: &str, view: &mut VisualTestContext) {
    board.update_in(view, |board, window, cx| {
        let Some(Editor::Move(moving)) = &board.editor else {
            panic!("no dialog");
        };
        let select = moving.select().clone();
        select.update(cx, |select: &mut SelectState<_>, cx| {
            select.set_selected_value(&id.to_owned(), window, cx);
            cx.notify();
        });
    });
    settle(view);
}

/// Why the chosen place does not do.
fn problem(view: &mut VisualTestContext) -> Option<String> {
    view.update(|window, _| {
        let line = window.try_find("move-problem")?;
        line.text().map(|text| text.to_string())
    })
}

#[gpui_kit::test]
fn move_up_and_down_pass_the_page_beside_it(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = handbook(kind);
        let (board, view) = list(cx);
        let said = toasts(&board, view);
        click("project-page-fold:handbook", view);
        menu("rollback", view);
        choose("Move up", view);
        assert_eq!(
            service.record().under(Some("handbook")),
            ["Rollback", "Releases"]
        );
        assert_eq!(tree(&board, view)[2..4], ["-- Rollback", "-- Releases"]);
        assert_eq!(said.take(), ["“Rollback” moved up."]);
        menu("rollback", view);
        choose("Move down", view);
        assert_eq!(tree(&board, view)[2..4], ["-- Releases", "-- Rollback"]);
        assert_eq!(said.take(), ["“Rollback” moved down."]);
        let writes = service.writes();
        assert_eq!(writes, ["PUT /documents/rollback/parent"; 2], "{kind:?}");
        menu("rollback", view);
        choose("Move down", view);
        assert_eq!(service.writes().len(), 2, "it is the last page there");
    }
}

#[gpui_kit::test]
fn move_puts_a_page_and_those_below_it_where_it_was_told(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = handbook(kind);
        let (board, view) = list(cx);
        let said = toasts(&board, view);
        click("project-page-fold:handbook", view);
        menu("releases", view);
        choose("Move…", view);
        assert!(shows("confirm-dialog", view) && shows("move-along", view));
        click("confirm-action", view);
        assert!(service.writes().is_empty(), "no place is chosen");
        put_under(&board, "checklist", view);
        assert_eq!(problem(view), None);
        click("confirm-action", view);
        assert!(!shows("confirm-dialog", view));
        assert_eq!(said.take(), ["“Releases” moved under “Checklist”."]);
        let moved = [
            "- Runbook",
            "- Handbook",
            "-- Rollback",
            "- Checklist",
            "-- Releases",
        ];
        assert_eq!(tree(&board, view), moved, "{kind:?}");
        menu("releases", view);
        choose("Move…", view);
        put_under(&board, "", view);
        click("confirm-action", view);
        assert_eq!(said.take(), ["“Releases” moved to the top level."]);
        assert_eq!(service.record().under(Some("releases")), ["Signing"]);
    }
}

#[gpui_kit::test]
fn move_says_first_why_a_place_does_not_do(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    {
        let mut record = service.record();
        let mut above = "checklist";
        for (id, title) in [("two", "Two"), ("three", "Three"), ("four", "Four")] {
            record.pages.push(ServicePage::new(id, title, Some(above)));
            above = id;
        }
    }
    let (board, view) = list(cx);
    menu("handbook", view);
    choose("Move…", view);
    let places = [
        ("", "“Handbook” is already there."),
        ("handbook", "“Handbook” can’t go under itself."),
        (
            "signing",
            "“Signing” is below “Handbook”. Choose a page outside it.",
        ),
        (
            "three",
            "That would put “Signing” six levels down. Five is the most.",
        ),
        (
            "four",
            "That would put “Signing” seven levels down. Five is the most.",
        ),
    ];
    for (id, why) in places {
        put_under(&board, id, view);
        assert_eq!(problem(view).as_deref(), Some(why));
        click("confirm-action", view);
        assert!(service.writes().is_empty() && shows("confirm-dialog", view));
    }
    put_under(&board, "two", view);
    assert_eq!(problem(view), None);
    click("confirm-action", view);
    assert_eq!(service.record().under(Some("two")), ["Three", "Handbook"]);
}

#[gpui_kit::test]
fn archiving_a_page_with_pages_below_it_needs_a_choice(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    menu("handbook", view);
    choose("Archive…", view);
    click("confirm-action", view);
    assert!(service.writes().is_empty(), "nothing is chosen");
    view.update(|window, cx| window.click(("document-archive-pages", 1usize), cx));
    settle(view);
    click("confirm-action", view);
    assert_eq!(
        service.writes(),
        ["POST /documents/handbook/archive?children=archive"]
    );
    assert_eq!(tree(&board, view), ["- Runbook", "- Checklist"]);
    menu("checklist", view);
    choose("Archive…", view);
    assert!(!shows("document-archive-pages", view), "it has none");
    click("confirm-action", view);
    assert_eq!(tree(&board, view), ["- Runbook"]);
}
