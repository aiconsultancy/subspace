//! Text that is not sent outlives the tab it was typed in, and shows in every
//! window that has the document.

use gpui_kit::TestAppContext;
use subspace_framework::dashboard::Dashboard as _;

use super::{Slot, discussion, opened, press, reload, send, serving, typed, write};
use crate::{
    ProjectSection,
    documents::{
        comments::discussions::Discussions,
        tests::{
            open_served,
            service::{DOCUMENT, SHARED},
        },
    },
    view::tests::settle,
};

const WARNING: &str = "Unsent or unconfirmed document comment drafts will be discarded.";

#[gpui_kit::test]
fn typed_text_survives_a_refresh_another_page_and_a_closed_tab(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        let reply = Slot::Reply("first".into());
        press(&board, "document-comment-reply:first", view);
        write(&board, &reply, "Today's", view);
        write(&board, &Slot::New, "Half a thought", view);
        reload(&board, view);
        board.update(view, |board, cx| {
            board.show_page(
                crate::navigation::Destination::Page(ProjectSection::Overview),
                cx,
            )
        });
        settle(view);
        board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
        settle(view);
        open_served(&board, view);
        let kept = [&reply, &Slot::New].map(|slot| typed(&board, slot, view));
        assert_eq!(
            kept.map(Option::unwrap),
            ["Today's", "Half a thought"],
            "{kind:?}"
        );
    }
}

#[gpui_kit::test]
fn quitting_names_text_that_is_not_sent(cx: &mut TestAppContext) {
    let _service = serving(SHARED[0], |_| {});
    let (board, view) = opened(cx);
    let warnings = |view: &gpui_kit::VisualTestContext| {
        board.read_with(view, |board, cx| board.quit_warnings(cx))
    };
    assert!(warnings(view).is_empty());
    write(&board, &Slot::New, "Half a thought", view);
    assert_eq!(warnings(view), [WARNING]);
    board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
    settle(view);
    assert_eq!(warnings(view), [WARNING]);
    open_served(&board, view);
    send(&board, &Slot::New, view);
    assert!(warnings(view).is_empty());
}

#[gpui_kit::test]
fn two_windows_have_the_same_text(cx: &mut TestAppContext) {
    let _service = serving(SHARED[0], |_| {});
    let (board, view) = opened(cx);
    let here = discussion(&board, view);
    let there = view.update(|_, cx| {
        Discussions::shared(cx).update(cx, |discussions, cx| discussions.open(DOCUMENT, cx))
    });
    assert_eq!(here, there);
    there.update(view, |discussion, cx| {
        discussion.type_text(&Slot::New, "From the other window".into(), cx);
    });
    settle(view);
    let shown = typed(&board, &Slot::New, view);
    assert_eq!(shown.as_deref(), Some("From the other window"));
}

#[gpui_kit::test]
fn another_account_gets_none_of_it(cx: &mut TestAppContext) {
    let _service = serving(SHARED[0], |_| {});
    let (board, view) = opened(cx);
    write(&board, &Slot::New, "Half a thought", view);
    view.update(|_, cx| {
        let shared = Discussions::shared(cx);
        shared.update(cx, |discussions, _| discussions.account = Some(7));
    });
    let warnings = board.read_with(view, |board, cx| board.quit_warnings(cx));
    assert!(warnings.is_empty(), "it was typed under another account");
    board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
    settle(view);
    open_served(&board, view);
    assert_eq!(typed(&board, &Slot::New, view).as_deref(), Some(""));
}
