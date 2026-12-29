use gpui_kit::{TestAppContext, point, px, test::TestWindowExt as _};

use subspace_framework::dashboard::Dashboard as _;

use super::{has, json, offline_with, opened, press, render, settle_board};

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
    cx.update(|window, cx| crate::tests::click_id_current(window, "document-back", cx));
    render(cx);
    assert!(has(cx, "issues-detail"));
}

#[gpui_kit::test]
fn a_document_opens_by_its_key_or_from_its_issue(cx: &mut TestAppContext) {
    let fixture = offline_with(|request| {
        let row = |id: &str, reference: Option<&str>| json!({"id":id,"reference":reference,"title":"Sample guide","revisionNumber":1});
        let value = match request.path.as_str() {
            "/api/v1/me" => {
                json!({"userId":"fixture-me","kind":"human","displayName":"Ada Fixture",
                "features":["issueDocuments"]})
            }
            "/api/v1/issues/1/issue-documents" => json!({
                "items":[row("document-1", Some("SUB-DOC-1")), row("document-2", None)],
                "nextCursor":null
            }),
            "/api/v1/documents/SUB-DOC-1" => json!({
                "title":"Sample guide","content":"## Sample content","revision":1,"issueId":"1"
            }),
            "/api/v1/issues/1/issue-documents/document-2" => json!({
                "title":"Sample guide","body":"## Sample content","revisionNumber":1,"issueId":"1"
            }),
            _ => return None,
        };
        Some((200, value.to_string()))
    });
    let (board, cx) = opened(&fixture, cx);
    settle_board(&board, cx, |board| board.issue_view.documents.has_rows());
    for (document, path) in [
        ("document-1", "/api/v1/documents/SUB-DOC-1"),
        ("document-2", "/api/v1/issues/1/issue-documents/document-2"),
    ] {
        render(cx);
        cx.update(|window, cx| {
            crate::tests::click_id_current(window, format!("issue-document:{document}"), cx)
        });
        settle_board(&board, cx, |_| {
            let requests = fixture.mock.requests();
            requests.iter().any(|request| request.path == path)
        });
        render(cx);
        assert!(has(cx, "document-reader"));
        cx.update(|window, cx| crate::tests::click_id_current(window, "document-back", cx));
    }
}

#[gpui_kit::test]
fn the_document_reader_keeps_its_page_on_escape_and_shell_dismissal(cx: &mut TestAppContext) {
    let fixture = guide(5, "## Sample content");
    let (board, cx) = opened(&fixture, cx);
    board.update(cx, |board, cx| {
        assert!(board.follow_document_url("subspace-document:SUB-DOC-1/5", cx));
    });
    render(cx);
    assert!(has(cx, "document-reader"));
    cx.update(|window, cx| {
        assert_eq!(board.read(cx).modal(cx), None);
        assert!(!board.read(cx).palette_commands().is_empty());
        board.update(cx, |board, cx| board.dismiss(window, cx));
    });
    press(cx, "escape");
    assert!(has(cx, "document-reader"));
    cx.update(|window, cx| crate::tests::click_id(window, "document-back", cx));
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
fn a_tracker_link_in_the_document_reader_keeps_the_open_issue(cx: &mut TestAppContext) {
    let fixture = offline_with(|request| {
        if request.path != "/api/v1/documents/SUB-DOC-1/revisions/5" {
            return None;
        }
        let host = &request.headers.iter().find(|(name, _)| name == "host")?.1;
        Some((200, json!({
            "title":"Sample guide", "content":format!("[Open issue](http://{host}/api/v1/issues/SUB-2?profile=subspace-api)"), "number":5
        }).to_string()))
    });
    let (board, cx) = opened(&fixture, cx);
    board.update(cx, |board, cx| {
        assert!(board.follow_document_url("subspace-document:SUB-DOC-1/5", cx));
    });
    settle_board(&board, cx, |_| {
        fixture
            .mock
            .requests()
            .iter()
            .any(|request| request.path == "/api/v1/documents/SUB-DOC-1/revisions/5")
    });
    cx.run_until_parked();
    render(cx);
    cx.update(|window, cx| {
        window.click_at(
            "rich-menu-Name(\"document-content\")",
            point(px(12.), px(8.)),
            cx,
        );
        let board = board.read(cx);
        assert!(board.document.is_some());
        assert_eq!(
            board.issue_view.snapshot.as_ref().unwrap().identifier(),
            "SUB-1"
        );
    });
    assert_eq!(
        cx.opened_url().as_deref(),
        Some(
            format!(
                "{}/api/v1/issues/SUB-2?profile=subspace-api",
                fixture.mock.base_url()
            )
            .as_str()
        )
    );
    assert!(has(cx, "document-reader"));
}
