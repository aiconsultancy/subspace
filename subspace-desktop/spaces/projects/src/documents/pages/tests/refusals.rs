//! What the service refuses, answers late or does not answer.

use serde_json::json;

use super::*;
use crate::documents::tests::toasts;

#[gpui_kit::test]
fn a_refused_move_says_why_and_shows_the_pages_as_they_are(cx: &mut TestAppContext) {
    let refusals = [
        (
            403,
            "Only the project’s contributors may move its documents.",
        ),
        (404, "Document not found."),
        (409, "Unarchive the document before you move it."),
    ];
    for (status, words) in refusals {
        let service = handbook(Kind::Subspace);
        let (board, view) = list(cx);
        let said = toasts(&board, view);
        service.record().refusal = Some((status, json!({"detail": words})));
        menu("checklist", view);
        service.record().pages[0].title = "Handbook, second edition".into();
        choose("Move up", view);
        let said = said.take();
        assert!(
            said.len() == 1 && !said[0].contains("moved"),
            "{status}: {said:?}"
        );
        if status != 404 {
            assert_eq!(said, [words]);
        }
        assert_eq!(tree(&board, view)[1], "- Handbook, second edition");
    }
}

#[gpui_kit::test]
fn a_page_that_changed_under_the_open_menu_is_not_moved(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    let said = toasts(&board, view);
    menu("checklist", view);
    {
        let mut record = service.record();
        record.pages[4].version = 7;
        record.pages[4].title = "Release checklist".into();
    }
    choose("Move up", view);
    assert!(said.take()[0].starts_with("The document changed meanwhile."));
    assert_eq!(tree(&board, view)[2], "- Release checklist");
    menu("checklist", view);
    choose("Move up", view);
    assert_eq!(
        tree(&board, view)[1],
        "- Release checklist",
        "with what is new"
    );
}

#[gpui_kit::test]
fn the_move_dialog_goes_on_with_a_page_that_changed(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    menu("checklist", view);
    choose("Move…", view);
    super::moving::put_under(&board, "handbook", view);
    service.record().pages[4].version = 7;
    click("confirm-action", view);
    assert!(shows("confirm-dialog", view));
    board.read_with(view, |board, _| assert!(board.error.is_some()));
    super::moving::put_under(&board, "handbook", view);
    click("confirm-action", view);
    assert!(!shows("confirm-dialog", view));
    let under = service.record().under(Some("handbook"));
    assert_eq!(under, ["Releases", "Rollback", "Checklist"]);
}

#[gpui_kit::test]
fn a_move_whose_reply_is_lost_shows_what_the_service_has(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    let said = toasts(&board, view);
    service.record().loses_reply = true;
    menu("checklist", view);
    choose("Move up", view);
    let said = said.take();
    assert!(
        said.len() == 1 && !said[0].ends_with("moved up."),
        "{said:?}"
    );
    assert_eq!(
        tree(&board, view),
        ["- Runbook", "- Checklist", "- Handbook"]
    );
}

#[gpui_kit::test]
fn a_read_from_before_a_move_does_not_undo_it(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    menu("checklist", view);
    board.update(view, |board, cx| board.show_documents(cx));
    choose("Move up", view);
    assert_eq!(service.record().under(None), ["Checklist", "Handbook"]);
    assert_eq!(
        tree(&board, view),
        ["- Runbook", "- Checklist", "- Handbook"]
    );
}

#[gpui_kit::test]
fn a_late_answer_changes_nothing_in_another_project(cx: &mut TestAppContext) {
    let _service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    let said = toasts(&board, view);
    board.update(view, |board, cx| {
        board.fold_page("handbook", cx);
        board.select("project-nav", cx);
    });
    settle(view);
    assert_eq!(tree(&board, view), Vec::<String>::new());
    assert!(said.take().is_empty());
}

/// Shows the list to a person with `access` to the project.
pub(super) fn as_person_with(
    board: &Board,
    access: serde_json::Value,
    view: &mut VisualTestContext,
) {
    board.update(view, |board, cx| {
        let record = board.record.as_mut().unwrap().as_mut().ok().unwrap();
        record.project.access = Some(serde_json::from_value(access).unwrap());
        cx.notify();
    });
    settle(view);
}

#[gpui_kit::test]
fn a_row_offers_only_what_the_person_may_do(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    let mut archived = ServicePage::new("old", "Old notes", None);
    archived.archived = true;
    service.record().pages.push(archived);
    let (board, view) = list(cx);
    as_person_with(&board, json!({"canEditWork": true}), view);
    assert_eq!(menu("handbook", view), ["Move up", "Move down", "Move…"]);
    press("escape", view);
    assert!(!shows("document-actions:old", view));
    as_person_with(&board, json!({}), view);
    assert!(!shows("document-actions:handbook", view));
    as_person_with(
        &board,
        json!({"canEditWork": true, "canManageSettings": true}),
        view,
    );
    let all = [
        "New child page",
        "Move up",
        "Move down",
        "Move…",
        "Archive…",
    ];
    assert_eq!(menu("handbook", view), all);
    press("escape", view);
    assert!(shows("document-actions:old", view));
}

#[gpui_kit::test]
fn the_move_dialog_cannot_retry_in_a_different_home(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = handbook(kind);
        let (board, view) = list(cx);
        let said = toasts(&board, view);
        menu("checklist", view);
        choose("Move…", view);
        super::moving::put_under(&board, "handbook", view);
        {
            let mut record = service.record();
            record.pages[4].version += 1;
            record.pages[4].home = "another-project";
        }
        click("confirm-action", view);
        assert!(!shows("confirm-dialog", view));
        assert!(said.take()[0].contains("current home"));
        assert_eq!(service.writes().len(), 1);
    }
}
