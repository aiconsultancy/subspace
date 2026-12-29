use super::{Page, ProjectSection, settle};
use crate::documents::tests::row;
use crate::view::tests::click_and_draw;
use crate::view::tests::wide_no_frame;
use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use subspace_framework::dashboard::icon_button::IconButtonSize;

#[gpui_kit::test]
fn overview_shows_recent_documents_and_links_to_the_projects_documents(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::default(), Page::Overview, cx);
    board.update(view, |board, cx| {
        board.documents.recent.result = Some(Ok(serde_json::from_value(serde_json::json!([
            {"id":"newer","title":"Newer plan","version":1,"revisionNumber":2,
             "lastEditedAt":"2026-11-28T10:00:00Z"},
            {"id":"older","title":"Older guide","version":1,"revisionNumber":1,
             "lastEditedAt":"2026-11-26T10:00:00Z"}
        ]))
        .unwrap()));
        cx.notify();
    });
    settle(view);
    view.update(|window, cx| {
        let newer = window.find("project-recent-document:newer");
        let older = window.find("project-recent-document:older");
        assert!(newer.bounds().top() < older.bounds().top());
        click_and_draw(window, "project-see-documents", cx);
    });
    settle(view);
    view.update(|window, cx| {
        let projects = board.read(cx);
        assert_eq!(projects.selected.as_deref(), Some("project-sub"));
        assert!(projects.section == ProjectSection::Documents);
        assert!(window.try_find("project-documents").is_some());
    });
}

#[gpui_kit::test]
fn a_recent_document_opens_beside_the_overview(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::default(), Page::Overview, cx);
    let mut recent = row("newer", "Newer plan");
    recent.last_edited_at = Some("2026-11-28T10:00:00Z".parse().unwrap());
    board.update(view, |board, cx| {
        board.documents.recent.result = Some(Ok(vec![recent]));
        cx.notify();
    });
    settle(view);
    view.update(|window, cx| click_and_draw(window, "project-recent-document:newer", cx));
    settle(view);
    view.update(|window, cx| {
        let open = &board.read(cx).documents.open;
        assert_eq!(open.active().unwrap().title(), "Newer plan");
        let back = window.find("project-document-back");
        assert_eq!(back.label(), Some("Back to overview"));
        let tabs = window.within("projects-open-tabs");
        assert_eq!(tabs.find(0usize).label(), Some("Overview"));
        click_and_draw(window, "project-document-back", cx);
    });
    settle(view);
    view.update(|window, _| {
        assert!(window.try_find("project-recent-document:newer").is_some());
    });
}
