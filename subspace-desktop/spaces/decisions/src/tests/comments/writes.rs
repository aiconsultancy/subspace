//! Edits, deletes and replies: each sent once at the version shown, a
//! conflict that keeps the text, and a reload that keeps every draft.

use std::sync::{Arc, Mutex};

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_api_client::decision_comments::DecisionCommentError;

use super::{ALEX, ME, Spec, comment, open, page, quiet, root, writes};
use crate::Decisions;
use crate::comments::{Origin, Read, Service, Slot, Write};
use crate::tests::{click, has, label, render};

type Sent = Arc<Mutex<Vec<Write>>>;

/// Sends `text` from composer `slot` on decision d1, as its submit does.
pub(super) fn submit(
    board: &Entity<Decisions>,
    slot: Slot,
    text: &str,
    cx: &mut VisualTestContext,
) {
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            board.submit_comment("d1", slot, text, window, cx);
        });
    });
    render(cx);
}

/// The text in comment `id`'s open edit composer.
fn edit_text(board: &Entity<Decisions>, id: &str, cx: &mut VisualTestContext) -> Option<String> {
    cx.update(|_, cx| {
        let comments = board.read(cx).comments.as_ref()?;
        let draft = comments.editing(id)?;
        Some(draft.composer.read(cx).text(cx))
    })
}

/// Comment c1 by the signed-in person, read at version 1 and at version 2
/// after that, as if someone else edited it; an edit at version 1 is
/// refused as a conflict.
fn edited_elsewhere(sent: &Sent) -> Service {
    let reads = Arc::new(Mutex::new(0));
    let seen = sent.clone();
    Service {
        read: Arc::new(move |_, _| {
            let mut reads = reads.lock().unwrap();
            *reads += 1;
            Ok(page(vec![root(
                "c1",
                ME,
                if *reads == 1 { 1 } else { 2 },
                0,
            )]))
        }),
        write: Arc::new(move |write, _| {
            seen.lock().unwrap().push(write.clone());
            match write {
                Write::Edit { version: 1, .. } => Err(DecisionCommentError::Conflict),
                _ => Ok(Some(comment(&Spec {
                    id: "c1",
                    author: ME,
                    body: "Mine.",
                    version: 3,
                    parent: None,
                    replies: 0,
                }))),
            }
        }),
        ..quiet()
    }
}

fn edit_versions(sent: &Sent) -> Vec<i64> {
    writes(sent)
        .iter()
        .filter_map(|write| match write {
            Write::Edit { version, .. } => Some(*version),
            _ => None,
        })
        .collect()
}

#[gpui_kit::test]
fn an_edit_conflict_keeps_the_text_and_saves_over_the_current_version(cx: &mut TestAppContext) {
    let sent = Sent::default();
    let (board, cx) = open(edited_elsewhere(&sent), cx);
    click(cx, "decisions-comment-edit:c1");
    let editor = board.read_with(cx, |board, _| {
        let comments = board.comments.as_ref().unwrap();
        comments.editing("c1").unwrap().composer.clone()
    });
    cx.update(|window, cx| {
        editor.update(cx, |editor, cx| editor.set_text("Mine.", window, cx));
    });
    submit(&board, Slot::Edit("c1".into()), "Mine.", cx);
    let notice = board.read_with(cx, |board, _| {
        let comments = board.comments.as_ref().unwrap();
        let origin = Origin::Composer(Slot::Edit("c1".into()));
        comments.notice_for(&origin).map(str::to_owned)
    });
    assert_eq!(
        edit_text(&board, "c1", cx).as_deref(),
        Some("Mine."),
        "the edit stays open with the person's text"
    );
    assert!(notice.is_some_and(|words| words.contains("save again")));
    assert!(
        has(cx, "decisions-comment-body:c1"),
        "the current text shows"
    );
    submit(&board, Slot::Edit("c1".into()), "Mine.", cx);
    assert_eq!(edit_versions(&sent), [1, 2]);
    assert_eq!(edit_text(&board, "c1", cx), None, "a saved edit closes");
}

#[gpui_kit::test]
fn delete_asks_first_and_leaves_a_tombstone(cx: &mut TestAppContext) {
    let sent = Sent::default();
    let seen = sent.clone();
    let service = Service {
        read: Arc::new(|_, _| Ok(page(vec![root("c1", ME, 4, 0)]))),
        write: Arc::new(move |write, _| {
            seen.lock().unwrap().push(write.clone());
            Ok(None)
        }),
        ..quiet()
    };
    let (_board, cx) = open(service, cx);
    click(cx, "decisions-comment-delete:c1");
    assert!(has(cx, "decisions-comment-delete-ask:c1"));
    assert!(
        writes(&sent).is_empty(),
        "nothing is deleted before the confirmation"
    );
    click(cx, "decisions-comment-delete-confirm:c1");
    assert_eq!(
        writes(&sent),
        [Write::Delete {
            decision: "d1".into(),
            comment: "c1".into(),
            version: 4,
        }]
    );
    assert!(has(cx, "decisions-tombstone:c1"));
    assert!(!has(cx, "decisions-comment-delete-ask:c1"));
}

/// Alex's root comment c1 with no replies; a reply posts as r1.
fn replying(sent: &Sent, reads: &Arc<Mutex<u32>>) -> Service {
    let seen = sent.clone();
    let counted = reads.clone();
    Service {
        read: Arc::new(move |read, _| {
            Ok(match read {
                Read::Roots { .. } => {
                    *counted.lock().unwrap() += 1;
                    page(vec![root("c1", ALEX, 1, 0)])
                }
                Read::Replies { .. } => page(Vec::new()),
            })
        }),
        write: Arc::new(move |write, _| {
            seen.lock().unwrap().push(write.clone());
            Ok(Some(comment(&Spec {
                id: "r1",
                author: ME,
                body: "On it.",
                version: 1,
                parent: Some("c1"),
                replies: 0,
            })))
        }),
        ..quiet()
    }
}

#[gpui_kit::test]
fn a_reload_reads_the_comments_again_and_keeps_drafts(cx: &mut TestAppContext) {
    let reads = Arc::new(Mutex::new(0));
    let (board, cx) = open(replying(&Sent::default(), &reads), cx);
    let composer = board.read_with(cx, |board, _| {
        board
            .comments
            .as_ref()
            .unwrap()
            .drafts
            .root
            .composer
            .clone()
    });
    cx.update(|window, cx| {
        composer.update(cx, |composer, cx| {
            composer.set_text("Half written", window, cx)
        });
    });
    board.update(cx, |board, cx| board.read_page(cx));
    cx.run_until_parked();
    assert_eq!(
        *reads.lock().unwrap(),
        2,
        "a reload reads the comments again"
    );
    let kept = cx.update(|_, cx| composer.read(cx).text(cx));
    assert_eq!(kept, "Half written");
}

#[gpui_kit::test]
fn a_reply_posts_under_its_root(cx: &mut TestAppContext) {
    let sent = Sent::default();
    let (board, cx) = open(replying(&sent, &Arc::default()), cx);
    click(cx, "decisions-comment-reply:c1");
    assert!(replying_to(&board, "c1", cx));
    submit(&board, Slot::Reply("c1".into()), "On it.", cx);
    assert_eq!(
        writes(&sent),
        [Write::Post {
            decision: "d1".into(),
            body: "On it.".into(),
            parent: Some("c1".into()),
        }]
    );
    assert!(has(cx, "decisions-comment:r1"));
    assert_eq!(
        label(cx, "decisions-comment-thread:c1").as_deref(),
        Some("Hide replies")
    );
    assert!(!replying_to(&board, "c1", cx), "a posted reply closes");
}

pub(super) fn replying_to(
    board: &Entity<Decisions>,
    root: &str,
    cx: &mut VisualTestContext,
) -> bool {
    board.read_with(cx, |board, _| {
        let comments = board.comments.as_ref().unwrap();
        comments.drafts.replies.contains_key(root)
    })
}
