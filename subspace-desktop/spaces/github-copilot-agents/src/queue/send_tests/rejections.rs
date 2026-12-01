use std::sync::Arc;

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_framework::core::http::status;

use super::{Calls, START_ID, Sender, click, confirmation, fake, queued, task};
use crate::CopilotAgents;

#[gpui_kit::test]
fn an_authoritative_http_rejection_releases_the_claim(cx: &mut TestAppContext) {
    let fixture = queued(&[("example/one", "Risk A")]);
    let calls: Calls = Arc::default();
    let seen = calls.clone();
    let sender: Sender = Arc::new(move |start, scope, submission| {
        seen.lock().expect("calls").push((start, scope));
        submission.begin_dispatch().expect("POST admitted");
        submission.reject(status::UNAUTHORIZED);
        Err("Test-only unauthorised response".into())
    });
    let (space, cx) = confirmation(cx, &fixture, sender);
    click(cx, START_ID);

    let calls = calls.lock().expect("calls");
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0].1.configured_repos,
        ["example/one".to_owned(), "example/two".to_owned()]
    );
    assert_eq!(fixture.queue.items().expect("items").len(), 1);
    assert_send_error(&space, cx, "GitHub rejected the task request");
}

#[gpui_kit::test]
fn a_queued_repository_outside_the_app_scope_never_dispatches(cx: &mut TestAppContext) {
    let fixture = queued(&[("example/other", "Risk A")]);
    let (sender, calls) = fake(Ok(task("unexpected-task", "example/other")));
    let (space, cx) = confirmation(cx, &fixture, sender);
    click(cx, START_ID);

    assert!(calls.lock().expect("calls").is_empty());
    assert_eq!(fixture.queue.items().expect("items").len(), 1);
    assert_send_error(&space, cx, "repo is not allowed");
}

fn assert_send_error(space: &Entity<CopilotAgents>, cx: &mut VisualTestContext, expected: &str) {
    space.read_with(cx, |space, _| {
        let confirm = space.queue.confirm.as_ref().expect("confirmation");
        assert!(
            confirm
                .error
                .as_deref()
                .is_some_and(|error| error.contains(expected))
        );
    });
}
