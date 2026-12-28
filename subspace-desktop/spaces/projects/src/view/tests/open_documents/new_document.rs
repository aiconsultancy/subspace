//! The New document form, which waits for the document types.

use gpui_kit::{Context, TestAppContext, VisualTestContext, Window, test::TestWindowExt as _};
use subspace_framework::dashboard::{Dashboard as _, icon_button::IconButtonSize};

use super::super::{Page, settle, wide};
use super::{click, list, open};
use crate::{ProjectSection, Projects, milestone_page::Detail, navigation::Destination};

#[gpui_kit::test]
fn a_new_documents_form_opens_only_over_the_list(cx: &mut TestAppContext) {
    type Way = fn(&mut Projects, &mut Window, &mut Context<Projects>);
    let ways: [(&str, Way); 4] = [
        ("an open document", |board, _, cx| {
            board.show_document("notes", cx);
        }),
        ("a milestone", |board, _, _| {
            board.milestone_pages.detail = Some(Detail {
                milestone: "milestone-first".into(),
            });
        }),
        ("another section", |board, _, cx| {
            board.show_page(Destination::Page(ProjectSection::Overview), cx);
        }),
        ("another Space", |board, window, cx| {
            board.deactivate(window, cx);
        }),
    ];
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    list(&board, view);
    open("notes", &board, view);
    let back_to_the_list = |view: &mut VisualTestContext| {
        board.update(view, |board, cx| {
            board.active = true;
            board.show_page(Destination::Page(ProjectSection::Documents), cx);
        });
        // No account is signed in, so a read of the list is refused.
        settle(view);
        list(&board, view);
    };
    for (name, leave) in ways {
        back_to_the_list(view);
        view.update(|window, cx| {
            window.click("project-document-add", cx);
            board.update(cx, |board, cx| {
                assert!(board.documents.busy(), "the types are being read");
                leave(board, window, cx);
            });
        });
        settle(view);
        board.read_with(view, |board, _| {
            assert!(!board.documents.busy(), "{name} is not kept busy");
            assert!(!board.editing_held(), "{name} is not held");
        });
        back_to_the_list(view);
        click("project-document-add", view);
        assert!(board.read_with(view, |board, _| board.editing_held()));
        click("project-document-cancel", view);
    }
}
