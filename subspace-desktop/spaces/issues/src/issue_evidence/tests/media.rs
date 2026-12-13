mod refresh;
mod viewer;

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use gpui_kit::{Role, TestAppContext, test::TestWindowExt as _};
use serde_json::{Value, json};
use subspace_framework::client_test_support::{Mock, Request};

use crate::tests::{
    has, label,
    offline::{self, Offline, settle_board},
    render,
};

use super::{AUTHOR, COUNT, PATH, author, entry, open, page, wait_for_evidence};

fn media_fixture() -> Offline {
    media_fixture_with_screenshot(Arc::new(AtomicBool::new(true)))
}

fn media_fixture_with_screenshot(screenshot: Arc<AtomicBool>) -> Offline {
    let switches = Arc::new(offline::Switches::default());
    let answers = switches.clone();
    let png = preview_png();
    let mock = Mock::with_bytes(move |r| {
        if r.path.starts_with(&format!("{PATH}/")) || r.path == "/api/v1/issues/media/issue-image" {
            return (
                200,
                vec![
                    ("Content-Type".into(), "image/png".into()),
                    ("X-Content-Type-Options".into(), "nosniff".into()),
                ],
                png.clone(),
            );
        }
        if let Some((status, body)) = offline::refusal(&r.path, &answers) {
            return (status, Vec::new(), body.into_bytes());
        }
        let body = media_answer(r, png.len(), screenshot.load(Ordering::Acquire))
            .unwrap_or_else(|| offline::api(&r.path, &answers));
        (200, Vec::new(), body.to_string().into_bytes())
    });
    Offline { mock, switches }
}

fn preview_png() -> Vec<u8> {
    let mut buffer = std::io::Cursor::new(Vec::new());
    image::RgbImage::new(2, 1)
        .write_to(&mut buffer, image::ImageFormat::Png)
        .unwrap();
    buffer.into_inner()
}

fn media_answer(request: &Request, size: usize, screenshot: bool) -> Option<Value> {
    let path = request.path.split('?').next()?;
    let data = match path {
        PATH => {
            let images = if screenshot {
                &["screenshot-a", "screenshot-b"][..]
            } else {
                &["screenshot-b"][..]
            };
            let mut first = entry("entry-a", "Chart replay", images, size);
            first["mediaRevision"] = json!(if screenshot { 2 } else { 3 });
            vec![
                first,
                entry("entry-b", "Keyboard replay", &["screenshot-c"], size),
            ]
        }
        "/api/v1/issues/1/documents" => vec![
            json!({"id":"doc","reference":"SUB-DOC-1","title":"Fixture design",
            "revision":1,"type":"spec","archived":false}),
        ],
        "/api/v1/issues/SUB-1/images" => vec![
            json!({"id":"issue-image","issueId":"1","fileName":"Chart.png",
            "contentType":"image/png","sizeBytes":size,"url":"/api/v1/issues/media/issue-image",
            "sha256":"fixture","createdAt":"2026-11-28T12:00:00Z","uploadedBy":author()}),
        ],
        "/api/v1/issues/SUB-1/attachments" => vec![json!({"mediaId":"issue-file","kind":"file",
            "fileName":"Notes.md","contentType":"text/markdown","sizeBytes":10,"version":1})],
        "/api/v1/issues/SUB-1/activity" | "/api/v1/issues/1/activity" => events(),
        _ => return None,
    };
    Some(page(data))
}

fn events() -> Vec<Value> {
    [
        ("added", "added", json!({"evidenceId":"entry-a"})),
        ("edited", "edited", json!({"evidenceId":"entry-a"})),
        (
            "screenshot-added",
            "edited",
            json!({"evidenceId":"entry-a","addedMediaId":"screenshot-b"}),
        ),
        (
            "screenshot-removed",
            "edited",
            json!({"evidenceId":"entry-a","removedMediaId":"screenshot-b"}),
        ),
        ("removed", "removed", json!({"evidenceId":"entry-a"})),
    ]
    .into_iter()
    .map(|(id, verb, data)| {
        json!({
            "id":id, "kind":format!("evidence.{verb}"), "occurredAt":"2026-11-28T12:00:00Z",
            "displayAt":"2026-11-28T12:00:00Z", "actor":{"type":"human", "person":author()},
            "data":data
        })
    })
    .collect()
}

#[gpui_kit::test]
fn evidence_renders_between_documents_and_images_with_media_kept_apart(cx: &mut TestAppContext) {
    let fixture = media_fixture();
    let (board, cx) = open(&fixture, cx);
    settle_board(&board, cx, |board| {
        board.issue_view.documents.has_rows()
            && board.issue_evidence_count() == Some(2)
            && board.issue_view.snapshot.as_ref().is_some_and(|issue| {
                issue.images().items().len() == 1 && issue.files().items().len() == 1
            })
    });
    render(cx);
    assert_eq!(label(cx, "issue-evidence").as_deref(), Some("Evidence · 2"));
    assert_eq!(label(cx, COUNT).as_deref(), Some("Evidence: 2 items"));
    assert_eq!(
        label(cx, "issue-evidence-commit:entry-a").as_deref(),
        Some("Commit a1b2c3d4e5f6789012345678901234567890abcd")
    );
    cx.update(|window, _| {
        assert_eq!(
            window.find("issue-evidence-commit:entry-a").role(),
            Some(Role::Label)
        );
        let top = |id| window.find(id).bounds().top();
        assert!(top("issue-documents") < top("issue-evidence"));
        assert!(top("issue-evidence") < top("issue-images"));
        assert!(top("issue-evidence-image:screenshot-a") < top("image-tile:issue-image"));
        assert!(
            gpui_kit::base::test_support::texts(window)
                .iter()
                .any(|text| {
                    text.text() == "a1b2c3d"
                        && text
                            .path()
                            .iter()
                            .any(|id| id.to_string() == "issue-evidence-commit:entry-a")
                })
        );
    });
    assert!(!has(cx, "image-tile:screenshot-a"));
    assert!(!has(cx, "attachment-save:screenshot-a"));
    assert!(!has(cx, "attachment-remove:screenshot-a"));
    assert!(!has(cx, "issue-evidence-image:issue-image"));
    assert!(!has(cx, "issue-evidence-image:issue-file"));
    assert!(has(cx, "attachment-save:issue-file"));
    cx.update(|_, cx| {
        let board = board.read(cx);
        assert!(crate::media::view::descriptor(board, "screenshot-a").is_none());
        assert!(crate::media::view::descriptor(board, "issue-file").is_some());
    });
}

#[gpui_kit::test]
fn the_timeline_distinguishes_evidence_and_screenshot_changes(cx: &mut TestAppContext) {
    let fixture = media_fixture();
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    settle_board(&board, cx, |board| {
        board.issue_view.snapshot.as_ref().is_some_and(|issue| {
            issue
                .timeline()
                .page()
                .is_some_and(|page| page.items.len() == 5)
        })
    });
    board.update(cx, |board, cx| {
        board.show_timeline(crate::detail::timeline::TimelineMode::All, cx)
    });
    render(cx);
    cx.update(|_, cx| board.read(cx).issue_view.scroll.scroll_to_bottom());
    render(cx);
    for (row, summary) in [
        ("added", "Evidence added"),
        ("edited", "Evidence edited"),
        ("screenshot-added", "Evidence screenshot added"),
        ("screenshot-removed", "Evidence screenshot removed"),
        ("removed", "Evidence removed"),
    ] {
        cx.update(|window, cx| {
            window.right_click(format!("plain-menu-Name(\"timeline-summary:{row}\")"), cx);
        });
        render(cx);
        cx.update(|window, cx| window.within("popup-menu").click(0usize, cx));
        render(cx);
        assert_eq!(
            cx.read_from_clipboard().and_then(|item| item.text()),
            Some(format!("{AUTHOR} · {summary}"))
        );
    }
}
