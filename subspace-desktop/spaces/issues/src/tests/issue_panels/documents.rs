use gpui_kit::{TestAppContext, test::TestWindowExt as _};

use super::{has, json, offline_with, opened, render, settle_board};

/// One issue document whose latest revision is `latest`, with revision 5
/// readable as `content`.
fn guide(latest: u32, content: &'static str) -> super::Offline {
    offline_with(move |request| {
        let value = match request.path.as_str() {
            "/api/v1/issues/1/documents" => json!({
                "items":[{"id":"document-1","reference":"SUB-DOC-1","title":"Sample guide",
                    "revision":latest,"type":"spec","archived":false}],"nextCursor":null
            }),
            "/api/v1/documents/SUB-DOC-1/revisions/5" => json!({
                "title":"Sample guide","content":content,"number":5
            }),
            _ => return None,
        };
        Some((200, value.to_string()))
    })
}

#[gpui_kit::test]
fn a_project_access_change_closes_the_document_reader(cx: &mut TestAppContext) {
    let fixture = guide(5, "## Sample content");
    let (board, cx) = opened(&fixture, cx);
    settle_board(&board, cx, |board| board.issue_view.documents.has_rows());
    board.update(cx, |board, cx| {
        assert!(board.follow_document_url("subspace-document:SUB-DOC-1/5", cx));
        board.follow_project_access(board.scope_epoch, cx);
    });
    render(cx);
    assert!(has(cx, "document-reader"));

    board.update(cx, |board, cx| {
        board.follow_project_access(board.scope_epoch + 1, cx);
        assert!(board.document.is_none());
        assert!(!board.issue_view.documents.has_rows());
    });
    render(cx);
    assert!(!has(cx, "document-reader"));
}

#[gpui_kit::test]
fn issue_documents_are_visible_and_a_pinned_link_reads_the_saved_revision(cx: &mut TestAppContext) {
    let fixture = guide(7, "## Historical content");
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

#[gpui_kit::test]
fn a_pinned_revision_offers_only_its_own_issue_screenshots(cx: &mut TestAppContext) {
    const IMAGE: &str = "00000000-0000-4000-8000-000000000001";
    const OTHER: &str = "00000000-0000-4000-8000-000000000002";
    let fixture = offline_with(|request| {
        let image = |id: &str, issue: &str| {
            json!({"id":id,"issueId":issue,"fileName":"Fixture.png","contentType":"image/png",
                "sizeBytes":64,"url":format!("/api/v1/issues/media/{id}"),"sha256":"fixture",
                "createdAt":"2026-11-16T12:00:00Z",
                "uploadedBy":{"userId":"fixture-me","kind":"human","displayName":"Ada Fixture","isFormerMember":false}})
        };
        let value = match request.path.as_str() {
            "/api/v1/documents/SUB-DOC-1/revisions/5" => json!({
                "title":"Saved design","number":5,
                "content":format!("![Upload design](nett-media:{IMAGE})\n\n![Unrelated](nett-media:{OTHER})")
            }),
            "/api/v1/documents/SUB-DOC-1" => json!({
                "title":"Current design","revision":6,"content":"Current revision", "issueId":"2"
            }),
            _ if request.path.starts_with("/api/v1/issues/2/images") => json!({
                "items":[image(IMAGE,"2"), image(OTHER,"1")], "nextCursor":null
            }),
            _ => return None,
        };
        Some((200, value.to_string()))
    });
    let (board, cx) = opened(&fixture, cx);
    board.update(cx, |board, cx| {
        assert!(board.follow_document_url("subspace-document:SUB-DOC-1/5", cx));
    });
    settle_board(&board, cx, |board| {
        board
            .document
            .as_ref()
            .is_some_and(|reader| reader.image(IMAGE).is_some())
    });
    render(cx);
    assert!(has(
        cx,
        "design-screenshot-open:00000000-0000-4000-8000-000000000001"
    ));
    assert!(!has(
        cx,
        "design-screenshot-open:00000000-0000-4000-8000-000000000002"
    ));
}

#[gpui_kit::test]
fn a_tracker_link_in_the_document_reader_leaves_the_open_issue(cx: &mut TestAppContext) {
    let fixture = guide(5, "## Sample content");
    let tracker = format!(
        "{}/api/v1/issues/SUB-2?profile=subspace-api",
        fixture.mock.base_url()
    );
    let (board, cx) = opened(&fixture, cx);
    settle_board(&board, cx, |board| board.issue_view.documents.has_rows());
    board.update(cx, |board, cx| {
        assert!(board.follow_document_url("subspace-document:SUB-DOC-1/5", cx));
        // Only evidence notes open tracker links in place; the reader would
        // otherwise cover the issue it opened.
        assert!(!board.follow_document_url(&tracker, cx));
    });
    render(cx);
    assert!(has(cx, "document-reader"));
}
