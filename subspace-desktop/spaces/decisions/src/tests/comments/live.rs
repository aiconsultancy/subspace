//! Changes made elsewhere: a hint for the open decision's comments reads
//! them again, a hint for the decision reads the page again, a hint for
//! another decision reads nothing, the stream follows the decision's
//! project for the account it was opened for until the page closes, and a
//! thread opened again reads its replies again.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use serde_json::json;
use subspace_api_client::Client;
use subspace_api_client::decision_updates::{DecisionChanged, DecisionUpdate, DecisionUpdates};
use subspace_framework::client_test_support::Mock;

use super::{ALEX, Spec, comment, open, page, quiet, root};
use crate::Decisions;
use crate::comments::{Read, Service};
use crate::load::Reader;
use crate::tests::{click, has, mount_with_no_frame, render};

fn hint(decision: &str, action: &str) -> DecisionUpdate {
    let hint: DecisionChanged = serde_json::from_value(json!({
        "decisionId": decision, "projectId": "project-WARP", "identifier": "D-00001-WARP",
        "action": action, "actorType": "human",
    }))
    .unwrap();
    DecisionUpdate::Changed(hint)
}

/// How often the page and its comments have been read.
#[derive(Default)]
struct Reads {
    pages: Arc<AtomicUsize>,
    comments: Arc<AtomicUsize>,
    followed: Arc<Mutex<Vec<String>>>,
    /// Whether somebody has added the comment c2.
    added: Arc<AtomicBool>,
}

impl Reads {
    fn now(&self) -> (usize, usize) {
        (
            self.pages.load(Ordering::SeqCst),
            self.comments.load(Ordering::SeqCst),
        )
    }
}

/// The Space with decision d1's page open, following `updates`.
fn following<'a>(
    updates: DecisionUpdates,
    reads: &Reads,
    cx: &'a mut TestAppContext,
) -> (Entity<Decisions>, &'a mut VisualTestContext) {
    let stream = Mutex::new(Some(updates));
    let (comments, followed) = (reads.comments.clone(), reads.followed.clone());
    let added = reads.added.clone();
    let service = Service {
        read: Arc::new(move |_, _| {
            comments.fetch_add(1, Ordering::SeqCst);
            let added = added.load(Ordering::SeqCst);
            let added = added.then(|| root("c2", ALEX, 1, 0));
            let first = root("c1", ALEX, 1, 0);
            Ok(page([first].into_iter().chain(added).collect()))
        }),
        follow: Arc::new(move |project, _| {
            followed.lock().unwrap().push(project.to_owned());
            stream.lock().unwrap().take()
        }),
        ..quiet()
    };
    let fixtures = crate::fixtures::reader();
    let (pages, detail) = (reads.pages.clone(), fixtures.detail.clone());
    let reader = Reader {
        list: fixtures.list,
        detail: Arc::new(move |id, lease| {
            pages.fetch_add(1, Ordering::SeqCst);
            detail(id, lease)
        }),
    };
    let (board, cx) = mount_with_no_frame(reader, cx);
    board.update(cx, |board, _| board.comment_service = service);
    board.update(cx, |board, cx| board.open_decision("d1", cx));
    render(cx);
    (board, cx)
}

#[gpui_kit::test]
fn hints_read_the_open_decision_or_its_comments_again(cx: &mut TestAppContext) {
    let (sender, updates) = DecisionUpdates::fixture();
    let reads = Reads::default();
    let (board, cx) = following(updates, &reads, cx);
    assert_eq!(*reads.followed.lock().unwrap(), ["project-WARP"]);
    let (pages, comments) = reads.now();
    let send = |update| {
        sender.send(update).unwrap();
        cx.run_until_parked();
        reads.now()
    };
    assert_eq!(send(hint("d1", "comment.created")), (pages, comments + 1));
    assert_eq!(
        send(hint("d9", "decision.updated")),
        (pages, comments + 1),
        "another decision"
    );
    assert_eq!(
        send(hint("d1", "decision.answerChanged")),
        (pages + 1, comments + 2)
    );
    assert_eq!(send(DecisionUpdate::Opened), (pages + 2, comments + 3));
    assert!(has(cx, "decisions-comment:c1"), "what shows stays");
    board.update(cx, |board, cx| board.forget_account(cx));
    cx.run_until_parked();
    assert!(
        sender.send(hint("d1", "comment.created")).is_err(),
        "signing out closes the stream"
    );
}

#[gpui_kit::test]
fn a_comment_from_between_the_first_read_and_the_stream_shows(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let (open, opens) = std::sync::mpsc::channel::<()>();
    let opens = Mutex::new(opens);
    let mock = Mock::with_headers(move |_| {
        _ = opens.lock().unwrap().recv();
        let headers = vec![("content-type".into(), "text/event-stream".into())];
        (200, headers, "event: ready\ndata: null\n\n".into())
    });
    let client = Client::loopback(&format!("{}/api", mock.base_url()), None).unwrap();
    let reads = Reads::default();
    let (_board, cx) = following(client.follow_decisions("WARP").unwrap(), &reads, cx);
    reads.added.store(true, Ordering::SeqCst);
    render(cx);
    assert!(has(cx, "decisions-comment:c1"));
    assert!(!has(cx, "decisions-comment:c2"), "nothing tells of it");
    open.send(()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !has(cx, "decisions-comment:c2") {
        assert!(Instant::now() < deadline, "it was not read again");
        std::thread::sleep(Duration::from_millis(10));
        render(cx);
    }
}

#[gpui_kit::test]
fn the_stream_stays_across_one_project_s_decisions_until_the_page_closes(cx: &mut TestAppContext) {
    let (sender, updates) = DecisionUpdates::fixture();
    let reads = Reads::default();
    let (board, cx) = following(updates, &reads, cx);
    board.update(cx, |board, cx| board.open_decision("d4", cx));
    cx.run_until_parked();
    assert_eq!(
        *reads.followed.lock().unwrap(),
        ["project-WARP"],
        "d4 is in d1's project, so the stream stays"
    );
    let (_, comments) = reads.now();
    sender.send(hint("d4", "comment.created")).unwrap();
    cx.run_until_parked();
    assert_eq!(reads.now().1, comments + 1, "and reads d4's comments");
    cx.update(|window, cx| board.update(cx, |board, cx| board.close_page(window, cx)));
    cx.run_until_parked();
    assert!(
        sender.send(hint("d4", "comment.created")).is_err(),
        "closing the page closes the stream"
    );
}

fn reply(id: &str) -> subspace_api_client::model::DecisionComment {
    comment(&Spec {
        id,
        author: ("user-sam", "Sam"),
        body: "Agreed.",
        version: 1,
        parent: Some("c1"),
        replies: 0,
    })
}

#[gpui_kit::test]
fn a_thread_opened_again_reads_replies_added_while_it_was_closed(cx: &mut TestAppContext) {
    let replies = Arc::new(AtomicUsize::new(0));
    let asked = replies.clone();
    let service = Service {
        read: Arc::new(move |read, _| {
            Ok(match read {
                Read::Roots { .. } => page(vec![root("c1", ALEX, 1, 2)]),
                Read::Replies { .. } if asked.fetch_add(1, Ordering::SeqCst) == 0 => {
                    page(vec![reply("r1")])
                }
                Read::Replies { .. } => page(vec![reply("r1"), reply("r2")]),
            })
        }),
        ..quiet()
    };
    let (_board, cx) = open(service, cx);
    click(cx, "decisions-comment-thread:c1");
    assert!(has(cx, "decisions-comment:r1"));
    assert!(!has(cx, "decisions-comment:r2"));
    click(cx, "decisions-comment-thread:c1");
    assert!(!has(cx, "decisions-comment:r1"), "the thread closed");
    click(cx, "decisions-comment-thread:c1");
    assert_eq!(
        replies.load(Ordering::SeqCst),
        2,
        "opening again reads again"
    );
    assert!(has(cx, "decisions-comment:r1"));
    assert!(
        has(cx, "decisions-comment:r2"),
        "the reply added meanwhile shows"
    );
}
