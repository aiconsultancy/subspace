//! Drafts the person has not sent: a new comment left with Escape, a reply
//! and an edit open at once, drafts kept while browsing other decisions,
//! and no writing in an archived project.

use std::sync::Arc;

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_api_client::model::DecisionDetail;
use subspace_framework::dashboard::composer::Composer;

use super::writes::replying_to;
use super::{ALEX, ME, open, page, quiet, root};
use crate::Decisions;
use crate::comments::Service;
use crate::load::{Lease, Leased, Reader};
use crate::tests::{click, has, mount_with, press, render};

/// Alex's root comment c1 and the signed-in person's c2.
fn two_roots() -> Service {
    Service {
        read: Arc::new(|_, _| Ok(page(vec![root("c1", ALEX, 1, 0), root("c2", ME, 1, 0)]))),
        ..quiet()
    }
}

fn root_composer(board: &Entity<Decisions>, cx: &mut VisualTestContext) -> Entity<Composer> {
    board.read_with(cx, |board, _| {
        board
            .comments
            .as_ref()
            .unwrap()
            .drafts
            .root
            .composer
            .clone()
    })
}

fn text(composer: &Entity<Composer>, cx: &mut VisualTestContext) -> String {
    cx.update(|_, cx| composer.read(cx).text(cx))
}

fn write(composer: &Entity<Composer>, text: &str, cx: &mut VisualTestContext) {
    cx.update(|window, cx| {
        composer.update(cx, |composer, cx| composer.focus(window, cx));
    });
    cx.simulate_input(text);
    render(cx);
}

#[gpui_kit::test]
fn escape_leaves_the_new_comment_and_keeps_its_text(cx: &mut TestAppContext) {
    let (board, cx) = open(quiet(), cx);
    let composer = root_composer(&board, cx);
    write(&composer, "Half written", cx);
    press(cx, "escape");
    assert_eq!(text(&composer, cx), "Half written");
    let (page_open, focused) = cx.update(|window, cx| {
        let board = board.read(cx);
        (board.page.is_some(), board.focus.is_focused(window))
    });
    assert!(page_open, "Escape leaves the editor, not the page");
    assert!(focused, "focus moves out to the Space");
}

#[gpui_kit::test]
fn a_reply_and_an_edit_stay_open_together(cx: &mut TestAppContext) {
    let (board, cx) = open(two_roots(), cx);
    assert!(
        !has(cx, "decisions-comment-edit:c1"),
        "Alex's comment has no Edit"
    );
    click(cx, "decisions-comment-reply:c1");
    let reply = board.read_with(cx, |board, _| {
        let comments = board.comments.as_ref().unwrap();
        comments.drafts.replies["c1"].composer.clone()
    });
    write(&reply, "On it", cx);
    // The open reply pushes c2's buttons below the fold, so the rest opens
    // as their clicks do.
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            board.start_edit("c2", window, cx);
            board.start_reply("c2", window, cx);
            board.start_reply("c1", window, cx);
        });
    });
    render(cx);
    assert!(replying_to(&board, "c1", cx), "the first reply stays");
    assert!(replying_to(&board, "c2", cx));
    assert!(board.read_with(cx, |board, _| {
        board.comments.as_ref().unwrap().editing("c2").is_some()
    }));
    assert_eq!(text(&reply, cx), "On it", "Reply again keeps the text");
}

#[gpui_kit::test]
fn drafts_stay_with_their_decision_while_browsing(cx: &mut TestAppContext) {
    let (board, cx) = open(two_roots(), cx);
    let first = root_composer(&board, cx);
    write(&first, "Half written", cx);
    click(cx, "decisions-comment-reply:c1");
    board.update(cx, |board, cx| board.open_decision("d2", cx));
    render(cx);
    render(cx);
    let other = root_composer(&board, cx);
    assert_eq!(text(&other, cx), "", "another decision has its own draft");
    cx.update(|window, cx| board.update(cx, |board, cx| board.close_page(window, cx)));
    board.update(cx, |board, cx| board.open_decision("d1", cx));
    render(cx);
    render(cx);
    assert_eq!(text(&root_composer(&board, cx), cx), "Half written");
    assert!(replying_to(&board, "c1", cx), "the reply comes back too");
    assert!(
        has(cx, "decisions-comment-composer:c1"),
        "and shows under its comment"
    );
    board.update(cx, |board, cx| board.forget_account(cx));
    assert!(
        board.read_with(cx, |board, _| board.comment_drafts.is_empty()),
        "signing out drops every draft"
    );
}

#[gpui_kit::test]
fn an_archived_project_takes_no_comments(cx: &mut TestAppContext) {
    let fixtures = crate::fixtures::reader();
    let reader = Reader {
        list: fixtures.list,
        detail: Arc::new(|id, _| {
            let mut detail: DecisionDetail = crate::fixtures::detail(id).unwrap();
            if let Some(project) = detail.item.project.as_mut() {
                project.archived = true;
            }
            Leased::Read(Lease::new(|| false), Ok(detail))
        }),
    };
    let (board, cx) = mount_with(reader, cx);
    board.update(cx, |board, _| board.comment_service = two_roots());
    board.update(cx, |board, cx| board.open_decision("d1", cx));
    render(cx);
    render(cx);
    assert!(has(cx, "decisions-comment:c2"), "the comments still show");
    for control in [
        "decisions-comment-composer",
        "decisions-comment-reply:c1",
        "decisions-comment-edit:c2",
        "decisions-comment-delete:c2",
    ] {
        assert!(!has(cx, control), "{control} in an archived project");
    }
}
