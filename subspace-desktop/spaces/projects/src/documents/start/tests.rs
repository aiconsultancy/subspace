//! What a new document can start from, and what the copy gets.

use gpui_kit::{TestAppContext, VisualTestContext};
use serde_json::json;

use crate::documents::pages::tests::{Board, choose, click, handbook, list, menu, menu_of, shows};
use crate::documents::tests::service::{Kind, SHARED, Service};
use crate::documents::tests::toasts;
use crate::view::tests::settle;

fn templates(kind: Kind) -> Service {
    let service = handbook(kind);
    {
        let mut record = service.record();
        record.features = vec!["documentNesting", "documentTemplates"];
        record.template("outline", None, None);
        record.template("trial", Some("project-sub"), Some("guide"));
        record.template("chart", Some("project-nav"), None);
        record.template("survey", None, Some("retired"));
    }
    service
}

/// The form of a new document in the project.
fn form(cx: &mut TestAppContext) -> (Board, &mut VisualTestContext) {
    let (board, view) = list(cx);
    click("project-document-add", view);
    (board, view)
}

fn start_from(template: &str, view: &mut VisualTestContext) {
    click("project-document-start", view);
    let name = if template == "blank" {
        "Blank document".to_owned()
    } else {
        format!("Template {template}")
    };
    choose(&name, view);
}

fn scroll_down(board: &Board, view: &mut VisualTestContext) {
    board.update(view, |board, cx| {
        board.milestone_pages.documents_scroll.scroll_to_bottom();
        cx.notify();
    });
    settle(view);
}

fn name(board: &Board, title: &'static str, view: &mut VisualTestContext) {
    board.update_in(view, |board, window, cx| {
        let form = board.documents.form.as_ref().unwrap();
        form.title
            .update(cx, |input, cx| input.set_value(title, window, cx));
    });
    settle(view);
}

/// The line about what the copy gets.
fn about(board: &Board, view: &VisualTestContext) -> Option<String> {
    board.read_with(view, |board, _| {
        let start = board.documents.form.as_ref()?.start.as_ref()?;
        Some(start.about(start.template().ok()??))
    })
}

#[gpui_kit::test]
fn a_new_document_offers_the_templates_of_its_project_and_the_organisation(
    cx: &mut TestAppContext,
) {
    for kind in SHARED {
        let _service = templates(kind);
        let (board, view) = form(cx);
        click("project-document-start", view);
        let entries = menu_of(view);
        let choices: Vec<_> = entries
            .iter()
            .filter(|label| label.starts_with("Template ") || label.starts_with("Blank"))
            .map(String::as_str)
            .collect();
        assert_eq!(
            choices,
            [
                "Blank document",
                "Template trial",
                "Template outline",
                "Template survey"
            ],
            "{kind:?}"
        );
        choose("Blank document", view);
        scroll_down(&board, view);
        click("project-document-cancel", view);
        board.update(view, |board, cx| board.select("project-nav", cx));
        settle(view);
        board.update(view, |board, cx| {
            let mut record = crate::view::tests::writable_record();
            record.project.id = "project-nav".into();
            board.record = Some(Ok(record));
            board.show_page(
                crate::navigation::Destination::Page(crate::ProjectSection::Documents),
                cx,
            );
        });
        settle(view);
        click("project-document-add", view);
        click("project-document-start", view);
        let entries = menu_of(view);
        assert!(
            entries.contains(&"Template chart".to_owned()),
            "{entries:?}"
        );
        assert!(!entries.contains(&"Template trial".to_owned()));
    }
}

#[gpui_kit::test]
fn a_service_without_templates_offers_no_choice(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = templates(kind);
        service.record().features = vec!["documentNesting"];
        let (board, view) = form(cx);
        assert!(shows("project-document-save", view));
        assert!(!shows("project-document-start", view), "{kind:?}");
        name(&board, "Notes", view);
        click("project-document-save", view);
        assert_eq!(service.record().created.len(), 1);
    }
}

#[gpui_kit::test]
fn a_copy_takes_the_text_and_type_of_its_template(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = templates(kind);
        let (board, view) = form(cx);
        let said = toasts(&board, view);
        start_from("trial", view);
        let copy = "You get an ordinary copy: later changes to the template leave it alone.";
        let words = format!("Type: Type guide. {copy}");
        assert_eq!(about(&board, view), Some(words));
        assert!(shows("project-document-start-about", view));
        name(&board, "Trial 4", view);
        click("project-document-save", view);
        assert_eq!(said.take(), ["Document created."]);
        let sent = service.record().created.pop().unwrap();
        assert_eq!(sent["templateId"], "trial", "{kind:?}");
        assert_eq!(sent.get("content"), None);
        assert_eq!(sent["referenceContext"]["target"]["kind"], "project");
        assert!(sent["referenceContext"]["version"].is_number());
        assert_eq!(sent["documentTypeId"], "guide");
    }
}

#[gpui_kit::test]
fn a_child_page_can_start_from_a_template_of_its_project(cx: &mut TestAppContext) {
    let service = templates(Kind::Subspace);
    let (board, view) = list(cx);
    menu("handbook", view);
    choose("New child page", view);
    start_from("trial", view);
    name(&board, "Trial 4", view);
    click("project-document-save", view);
    board.read_with(view, |board, _| {
        assert!(
            board.documents.form.is_none(),
            "{:?}",
            board.documents.error
        )
    });
    let sent = service.record().created.pop().unwrap();
    assert!(sent.get("referenceContext").is_none());
    assert_eq!(
        (&sent["templateId"], &sent["parentId"]),
        (&json!("trial"), &json!("handbook"))
    );
}

#[gpui_kit::test]
fn a_template_with_a_retired_type_makes_a_document_without_one(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = templates(kind);
        let (board, view) = form(cx);
        start_from("survey", view);
        let about = about(&board, view).unwrap();
        assert!(
            about.starts_with("Type: None, as Type retired is retired."),
            "{about}"
        );
        name(&board, "Survey 4", view);
        click("project-document-save", view);
        let sent = service.record().created.pop().unwrap();
        assert_eq!(sent.get("documentTypeId"), Some(&json!(null)), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_template_that_is_gone_asks_again_and_keeps_the_title(cx: &mut TestAppContext) {
    let service = templates(Kind::Subspace);
    let (board, view) = form(cx);
    start_from("trial", view);
    name(&board, "Trial 4", view);
    service
        .record()
        .templates
        .retain(|row| row["id"] != "trial");
    click("project-document-save", view);
    assert!(shows("project-document-start-gone", view));
    assert!(service.record().created.is_empty());
    click("project-document-save", view);
    assert!(service.record().created.is_empty(), "nothing is chosen");
    start_from("blank", view);
    assert!(!shows("project-document-start-gone", view));
    scroll_down(&board, view);
    click("project-document-save", view);
    assert_eq!(service.record().created[0]["title"], "Trial 4");
}

#[gpui_kit::test]
fn templates_that_do_not_load_leave_a_blank_document(cx: &mut TestAppContext) {
    let service = templates(Kind::Subspace);
    service.record().templates_fail = true;
    let (_board, view) = form(cx);
    assert!(shows("project-document-start-error", view));
    assert!(shows("project-document-start", view));
    service.record().templates_fail = false;
    click("project-document-start-retry", view);
    assert!(!shows("project-document-start-error", view));
    click("project-document-start", view);
    assert!(menu_of(view).contains(&"Template trial".to_owned()));
}

#[gpui_kit::test]
fn a_lost_reply_keeps_the_form_and_a_second_press_cannot_create_a_duplicate(
    cx: &mut TestAppContext,
) {
    for kind in SHARED {
        let service = templates(kind);
        let (board, view) = form(cx);
        let said = toasts(&board, view);
        start_from("trial", view);
        name(&board, "Trial 4", view);
        service.record().loses_reply = true;
        click("project-document-save", view);
        assert!(said.take().is_empty());
        board.read_with(view, |board, _| {
            assert!(board.documents.form.is_some());
            assert!(board.documents.uncertain);
            assert!(board.documents.error.is_some());
        });
        board.update(view, |board, cx| board.create_document(cx));
        settle(view);
        assert_eq!(service.record().created.len(), 1);
        click("project-document-cancel", view);
        assert!(board.read_with(view, |board, _| board.documents.form.is_none()));
    }
}

#[gpui_kit::test]
fn a_refresh_hides_withdrawn_templates_and_keeps_the_title(cx: &mut TestAppContext) {
    let service = templates(Kind::Subspace);
    let (board, view) = form(cx);
    name(&board, "Notes", view);
    service.record().features = vec!["documentNesting"];
    board.update(view, |board, cx| {
        board.check_templates(cx);
        assert!(!board.documents.busy());
    });
    settle(view);
    assert!(!shows("project-document-start", view));
    click("project-document-save", view);
    assert_eq!(service.record().created[0]["title"], "Notes");
}

#[gpui_kit::test]
fn losing_a_selected_template_requires_a_new_choice(cx: &mut TestAppContext) {
    let service = templates(Kind::Subspace);
    let (board, view) = form(cx);
    start_from("trial", view);
    name(&board, "Example", view);
    service.record().features = vec!["documentNesting"];
    board.update(view, |board, cx| board.check_templates(cx));
    settle(view);
    assert!(!shows("project-document-start", view));
    scroll_down(&board, view);
    click("project-document-save", view);
    assert!(service.record().created.is_empty());
    assert!(board.read_with(view, |board, _| {
        !board.documents.form.as_ref().unwrap().withdrawn
    }));
    scroll_down(&board, view);
    click("project-document-save", view);
    assert_eq!(service.record().created[0]["title"], "Example");
}
