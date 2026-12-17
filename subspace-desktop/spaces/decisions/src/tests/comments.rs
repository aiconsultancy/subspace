//! The page's Comments: threads, writes at the version shown, conflicts
//! that keep the text, drafts that survive browsing, live refresh and
//! @mention completion.

mod drafts;
mod live;
mod writes;

use std::sync::{Arc, Mutex};

use gpui_kit::{Entity, Focusable as _, TestAppContext, VisualTestContext};
use serde_json::json;
use subspace_api_client::decision_comments::DecisionCommentError;
use subspace_api_client::mentions::MentionCandidate;
use subspace_api_client::model::{DecisionComment, Page};

use super::{click, has, label, mount, render};
use crate::Decisions;
use crate::comments::{Read, Service, Write};
use crate::fixtures::OPERATOR;

/// No comments, and every write refused as unsupported.
pub(super) fn quiet() -> Service {
    Service {
        read: Arc::new(|_, _| Ok(page(Vec::new()))),
        lookup: Arc::new(|_, _, _| Err(subspace_api_client::Error::NotFound)),
        write: Arc::new(|_, _| Err(DecisionCommentError::Unsupported)),
        people: Arc::new(|_, _| None),
        follow: Arc::new(|_, _| None),
    }
}

pub(super) fn page(items: Vec<DecisionComment>) -> Page<DecisionComment> {
    serde_json::from_value(json!({"items": [], "nextCursor": null}))
        .map(|mut page: Page<DecisionComment>| {
            page.items = items;
            page
        })
        .unwrap()
}

pub(super) struct Spec<'a> {
    pub(super) id: &'a str,
    pub(super) author: (&'a str, &'a str),
    pub(super) body: &'a str,
    pub(super) version: i64,
    pub(super) parent: Option<&'a str>,
    pub(super) replies: u32,
}

pub(super) fn comment(spec: &Spec<'_>) -> DecisionComment {
    serde_json::from_value(json!({
        "id": spec.id,
        "decisionId": "d1",
        "parentCommentId": spec.parent,
        "author": {"userId": spec.author.0, "displayName": spec.author.1, "available": true, "kind": "human"},
        "body": spec.body,
        "version": spec.version,
        "createdAt": "2026-12-01T10:00:00Z",
        "replyCount": spec.replies,
        "mentions": [{"userId": "user-sam", "status": "canRead", "displayName": "Sam",
            "role": "contributor", "reason": null}],
    }))
    .unwrap()
}

pub(super) fn root(id: &str, author: (&str, &str), version: i64, replies: u32) -> DecisionComment {
    comment(&Spec {
        id,
        author,
        body: "Thanks @[Sam](member:user-sam), see ACME-12.",
        version,
        parent: None,
        replies,
    })
}

pub(super) const ALEX: (&str, &str) = ("user-alex", "Alex");
pub(super) const ME: (&str, &str) = (OPERATOR, "local-operator");

/// The Space with decision d1's page open, its comments read through
/// `service`.
pub(super) fn open(
    service: Service,
    cx: &mut TestAppContext,
) -> (Entity<Decisions>, &mut VisualTestContext) {
    let (board, cx) = mount(cx);
    board.update(cx, |board, _| board.comment_service = service);
    board.update(cx, |board, cx| board.open_decision("d1", cx));
    render(cx);
    render(cx);
    (board, cx)
}

pub(super) fn writes(sent: &Arc<Mutex<Vec<Write>>>) -> Vec<Write> {
    sent.lock().unwrap().clone()
}

#[gpui_kit::test]
fn threads_open_on_request_and_deleted_comments_leave_a_tombstone(cx: &mut TestAppContext) {
    let mut deleted = root("c2", ALEX, 3, 0);
    deleted.deleted_at = Some("2026-12-02T10:00:00Z".into());
    deleted.body.clear();
    let roots = vec![root("c1", ALEX, 1, 1), deleted];
    let service = Service {
        read: Arc::new(move |read, _| {
            Ok(match read {
                Read::Roots { .. } => page(roots.clone()),
                Read::Replies { root, .. } => {
                    assert_eq!(root, "c1");
                    page(vec![comment(&Spec {
                        id: "r1",
                        author: ("user-sam", "Sam"),
                        body: "Agreed.",
                        version: 1,
                        parent: Some("c1"),
                        replies: 0,
                    })])
                }
            })
        }),
        ..quiet()
    };
    let (_board, cx) = open(service, cx);
    assert!(has(cx, "decisions-comments"));
    assert!(
        label(cx, "decisions-comment:c1").is_some_and(|name| name.starts_with("Comment by Alex, "))
    );
    assert!(has(cx, "decisions-tombstone:c2"));
    assert!(!has(cx, "decisions-comment-edit:c1"), "Alex wrote it");
    assert!(!has(cx, "decisions-comment:r1"));
    assert_eq!(
        label(cx, "decisions-comment-thread:c1").as_deref(),
        Some("Show 1 reply")
    );
    click(cx, "decisions-comment-thread:c1");
    assert!(has(cx, "decisions-comment:r1"));
    assert!(has(cx, "decisions-comment-composer"));
}

#[gpui_kit::test]
fn a_new_comment_posts_once_and_clears_the_composer(cx: &mut TestAppContext) {
    let sent = Arc::new(Mutex::new(Vec::new()));
    let seen = sent.clone();
    let service = Service {
        write: Arc::new(move |write, _| {
            seen.lock().unwrap().push(write.clone());
            Ok(Some(root("c9", ME, 1, 0)))
        }),
        ..quiet()
    };
    let (board, cx) = open(service, cx);
    assert!(has(cx, "decisions-comments-empty"));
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
            composer.set_text("Looks right.", window, cx)
        });
    });
    render(cx);
    click(cx, "composer-submit");
    assert_eq!(
        writes(&sent),
        [Write::Post {
            decision: "d1".into(),
            body: "Looks right.".into(),
            parent: None,
        }]
    );
    assert!(has(cx, "decisions-comment:c9"));
    assert!(has(cx, "decisions-comment-edit:c9"), "the author may edit");
    let left = cx.update(|_, cx| composer.read(cx).text(cx));
    assert_eq!(left, "");
}

#[gpui_kit::test]
fn mentions_complete_from_the_project_s_people(cx: &mut TestAppContext) {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let seen = asked.clone();
    let service = Service {
        people: Arc::new(move |project, _| {
            seen.lock().unwrap().push(project.to_owned());
            Some(vec![
                MentionCandidate::new("user-sam", "Sam", false),
                MentionCandidate::new("user-alex", "Alex", true),
            ])
        }),
        ..quiet()
    };
    let (board, cx) = open(service, cx);
    let (view, composer) = board.read_with(cx, |board, _| {
        let root = &board.comments.as_ref().unwrap().drafts.root;
        (root.view.clone(), root.composer.clone())
    });
    cx.update(|window, cx| {
        let focus = composer.read(cx).input().read(cx).focus_handle(cx);
        window.focus(&focus, cx);
    });
    cx.simulate_input("Ask @sa");
    render(cx);
    let shown: Vec<String> = cx.update(|_, cx| view.read(cx).shown().map(str::to_owned).collect());
    assert_eq!(shown, ["Sam"]);
    assert_eq!(
        *asked.lock().unwrap(),
        ["project-WARP"],
        "the people who can see the decision's project, read once"
    );
    // Escape closes the list only: the page and the text stay.
    super::press(cx, "escape");
    assert!(!cx.update(|_, cx| view.read(cx).is_open()));
    assert!(board.read_with(cx, |board, _| board.page.is_some()));
    assert_eq!(cx.update(|_, cx| composer.read(cx).text(cx)), "Ask @sa");
    cx.simulate_input("m");
    render(cx);
    super::press(cx, "enter");
    let text = cx.update(|_, cx| composer.read(cx).text(cx));
    assert_eq!(text, "Ask @[Sam](member:user-sam) ");
}

#[gpui_kit::test]
fn a_server_without_decision_comments_shows_no_section(cx: &mut TestAppContext) {
    let service = Service {
        read: Arc::new(|_, _| Err(subspace_api_client::Error::NotFound)),
        ..quiet()
    };
    let (board, cx) = open(service, cx);
    assert!(board.read_with(cx, |board, _| board.comments.is_some()));
    assert!(!has(cx, "decisions-comments"));
}

#[gpui_kit::test]
fn comment_link_pages_to_a_reply_and_scrolls_once(cx: &mut TestAppContext) {
    use gpui_kit::px;
    let (board, cx) = mount(cx);
    let mut reply = root("reply", ALEX, 1, 0);
    reply.parent_comment_id = Some("parent".into());
    let found = reply.clone();
    board.update(cx, |board, cx| {
        board.comment_service = Service {
            lookup: Arc::new(move |decision, id, _| {
                assert_eq!((decision, id), ("d1", "reply"));
                Ok(found.clone())
            }),
            read: Arc::new(move |read, _| {
                Ok(match read {
                    Read::Roots { cursor: None, .. } => {
                        let mut first = page(vec![root("first", ALEX, 1, 0)]);
                        first.next_cursor = Some("next".into());
                        first
                    }
                    Read::Roots { .. } => page(vec![root("parent", ALEX, 1, 1)]),
                    Read::Replies { root, .. } => {
                        assert_eq!(root, "parent");
                        page(vec![reply.clone()])
                    }
                })
            }),
            ..quiet()
        };
        assert!(board.open_decision_link("subspace-decision:D-00001-WARP#comment=reply", cx));
    });
    for _ in 0..6 {
        cx.update(|window, cx| window.simulate_next_frame(cx));
        render(cx);
    }
    assert!(has(cx, "decisions-comment:reply"));
    board.read_with(cx, |board, _| {
        let page = board.shown_page().unwrap();
        assert!(page.jump.is_none());
        assert!(page.scroll.offset().y < px(0.));
    });
}

#[gpui_kit::test]
fn a_missing_comment_leaves_the_decision_open_and_stops_paging(cx: &mut TestAppContext) {
    let (board, cx) = mount(cx);
    board.update(cx, |board, cx| {
        assert!(!board.open_decision_link("subspace-decision:D-00001-WARP#comment=../private", cx));
        assert!(board.open_decision_link("subspace-decision:D-00001-WARP#comment=missing", cx));
    });
    for _ in 0..3 {
        render(cx);
    }
    assert!(has(cx, "decisions-comments-empty"));
    assert!(board.read_with(cx, |board, _| board.shown_page().unwrap().jump.is_none()));
}

#[gpui_kit::test]
fn comment_lookup_stops_after_four_extra_pages_even_with_a_repeating_cursor(
    cx: &mut TestAppContext,
) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let (board, cx) = mount(cx);
    let count = Arc::new(AtomicUsize::new(0));
    let calls = count.clone();
    board.update(cx, |board, cx| {
        board.comment_service = Service {
            lookup: Arc::new(|_, _, _| Ok(root("target", ALEX, 1, 0))),
            read: Arc::new(move |_, _| {
                assert!(calls.fetch_add(1, Ordering::SeqCst) < 5);
                let mut roots = page(vec![root("other", ALEX, 1, 0)]);
                roots.next_cursor = Some("again".into());
                Ok(roots)
            }),
            ..quiet()
        };
        assert!(board.open_decision_link("subspace-decision:D-00001-WARP#comment=target", cx));
    });
    for _ in 0..3 {
        render(cx);
    }
    assert_eq!(count.load(Ordering::SeqCst), 5);
    assert!(board.read_with(cx, |board, _| board.shown_page().unwrap().jump.is_none()));
    assert!(has(cx, "decisions-comments-more"));
}
