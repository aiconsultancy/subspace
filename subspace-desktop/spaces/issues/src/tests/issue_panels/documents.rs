use gpui_kit::{TestAppContext, test::TestWindowExt as _};

use super::{has, json, offline_with, opened, render, settle_board};

#[gpui_kit::test]
fn issue_documents_are_visible_and_a_pinned_link_reads_the_saved_revision(cx: &mut TestAppContext) {
    let fixture = offline_with(|request| {
        let value = match request.path.as_str() {
            "/api/v1/issues/1/documents" => json!({
                "items":[{"id":"document-1","reference":"SUB-DOC-1","title":"Sample guide",
                    "revision":7,"type":"spec","archived":false}],"nextCursor":null
            }),
            "/api/v1/documents/SUB-DOC-1/revisions/5" => json!({
                "title":"Sample guide","content":"## Historical content","number":5
            }),
            _ => return None,
        };
        Some((200, value.to_string()))
    });
    let (board, cx) = opened(&fixture, cx);
    let read = |path: &str| {
        fixture
            .mock
            .requests()
            .iter()
            .any(|request| request.path == path)
    };
    settle_board(&board, cx, |board| board.issue_view.documents.has_rows());
    render(cx);
    assert!(has(cx, "issue-documents"));
    board.update(cx, |board, cx| {
        assert!(board.follow_document_url("subspace-document:SUB-DOC-1/5", cx));
    });
    settle_board(&board, cx, |_| {
        read("/api/v1/documents/SUB-DOC-1/revisions/5")
    });
    render(cx);
    assert!(has(cx, "document-reader"));
    assert!(!read("/api/v1/documents/SUB-DOC-1"));
    cx.update(|window, cx| window.click("document-back", cx));
    render(cx);
    assert!(has(cx, "issues-detail"));
}
