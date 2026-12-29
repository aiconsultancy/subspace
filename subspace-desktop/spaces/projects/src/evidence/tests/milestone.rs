use gpui_kit::{Context, TestAppContext, point, px, test::TestWindowExt as _};
use serde_json::json;
use subspace_api_client::project_evidence::ProjectEvidenceRead;
use subspace_framework::dashboard::{full_text::Hit, icon_button::IconButtonSize};

use super::{Read, finish_read, hold_read};
use crate::view::tests::click_and_draw;
use crate::view::tests::narrow_no_frame;
use crate::{
    ProjectSection, Projects,
    documents::tests::{content, row},
    view::{
        scroll_state,
        tests::{Page, settle},
    },
};

#[gpui_kit::test]
fn milestone_back_uses_overview_when_evidence_becomes_unsupported(cx: &mut TestAppContext) {
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
        hold_read(board, Read::Refresh(1), cx);
        open_search_milestone(board, cx);
        assert!(board.section == ProjectSection::Evidence);
        assert!(board.milestone_pages.detail.is_some());
    });
    settle(view);
    board.update(view, |board, cx| {
        finish_read(board, |_| Ok(ProjectEvidenceRead::Unsupported), cx);
        assert!(board.milestone_pages.detail.is_some());
    });
    settle(view);
    view.update(|window, cx| click_and_draw(window, "milestone-back", cx));
    settle(view);
    view.update(|window, cx| {
        let board = board.read(cx);
        assert!(board.section == ProjectSection::Overview);
        assert!(board.milestone_pages.detail.is_none());
        assert!(window.try_find("project-evidence-loading").is_none());
    });
}

#[gpui_kit::test]
fn milestone_back_shows_documents_loaded_while_detail_was_open(cx: &mut TestAppContext) {
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        board.section = ProjectSection::Documents;
        board.read_fixture_documents(cx);
        assert!(board.documents.busy());
        open_search_milestone(board, cx);
    });
    settle(view);
    board.read_with(view, |board, _| {
        assert!(board.milestone_pages.detail.is_some());
        assert!(!board.documents.busy());
    });
    view.update(|window, cx| click_and_draw(window, "milestone-back", cx));
    settle(view);
    view.update(|window, cx| {
        assert!(board.read(cx).section == ProjectSection::Documents);
        assert!(window.try_find("project-document:fixture-notes").is_some());
        assert!(window.try_find("project-documents-loading").is_none());
    });
}

#[gpui_kit::test]
fn milestone_back_restores_the_document_reader_and_its_scroll(cx: &mut TestAppContext) {
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    for section in [ProjectSection::Overview, ProjectSection::Documents] {
        board.update(view, |board, cx| {
            board.section = section;
            let open = &mut board.documents.open;
            open.open_for_test(row("notes", "Fixture notes"), content("Fixture notes"));
            cx.notify();
        });
        settle(view);
        let offset = point(px(0.), px(-240.));
        board.update(view, |board, cx| {
            let document = board.documents.open.active().unwrap();
            document.scroll.set_offset(offset);
            open_search_milestone(board, cx);
        });
        settle(view);
        view.update(|window, cx| {
            click_and_draw(window, "milestone-back", cx);
            board.update(cx, |board, _| {
                assert!(board.documents.reading(), "Back reads the document");
                let open = &mut board.documents.open;
                open.open_for_test(row("notes", "Fixture notes"), content("Fixture notes"));
            });
        });
        settle(view);
        view.update(|window, cx| {
            let board = board.read(cx);
            let (id, scroll) = scroll_state(board);
            assert!(board.section == section);
            assert!(board.milestone_pages.detail.is_none());
            assert_eq!(
                board.documents.open.active().unwrap().title(),
                "Fixture notes"
            );
            assert!(window.try_find("project-document-back").is_some());
            assert_eq!(id, "project-document-reader-scroll");
            assert_eq!(scroll.offset(), offset);
        });
    }
}

fn open_search_milestone(board: &mut Projects, cx: &mut Context<Projects>) {
    let record = board.record.as_mut().unwrap().as_mut().unwrap();
    record.milestones = Ok(vec![
        serde_json::from_value(json!({
            "id": "delivery", "name": "First delivery", "status": "next", "version": 1
        }))
        .unwrap(),
    ]);
    board.projects = Some(Ok(vec![record.project.clone()]));
    board.open_search_hit(&milestone_hit(), cx);
}

fn milestone_hit() -> Hit {
    serde_json::from_value(json!({
        "target": {
            "scope": {
                "app": "fixture", "board": "projects", "endpoint": "https://example.com",
                "tenant": "fixture", "account": "fixture"
            },
            "id": "delivery"
        },
        "document": {
            "id": "delivery", "title": "First delivery", "body": "", "metadata": "",
            "parent_id": "project-sub", "kind": "milestone", "navigation": "delivery",
            "refreshed_at": 0
        },
        "excerpt": "First delivery", "score": 1.0
    }))
    .unwrap()
}
