use super::{Page, ProjectSection, narrow, settle};
use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use subspace_framework::dashboard::icon_button::IconButtonSize;

#[gpui_kit::test]
fn overview_shows_recent_documents_and_links_to_the_projects_documents_tab(
    cx: &mut TestAppContext,
) {
    let (board, view) = narrow(IconButtonSize::default(), Page::Overview, cx);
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
        window.click("project-see-documents", cx);
    });
    settle(view);
    view.update(|window, cx| {
        let projects = board.read(cx);
        assert_eq!(projects.selected.as_deref(), Some("project-sub"));
        assert!(projects.section == ProjectSection::Documents);
        assert!(window.try_find("project-documents").is_some());
    });
}
