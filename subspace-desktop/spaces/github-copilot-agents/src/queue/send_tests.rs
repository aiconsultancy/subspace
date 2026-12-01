//! Sending queued prompts as one task, with a fake sender: no test can start
//! a real task.

mod rejections;

use std::sync::Arc;
use std::{fs, path::Path};

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_framework::client_github::copilot_agents::{StartTask, TaskScope};
use subspace_framework::core::config::Config;
use subspace_framework::core::copilot_agent_tasks::TaskStore;
use subspace_framework::core::copilot_task_queue::{NewPrompt, TaskQueue};

use super::Sender;
use super::tests::{Calls, KIND, Queued, click, drawn, fake, ids_left, mount, queued, task};
use super::view::{ALLOW_ID, CANCEL_ID, DIALOG_ID, QUEUE_NAV_ID, SEND_ID, START_ID, item_id};
use crate::CopilotAgents;
use crate::model::cloud_key;
use crate::shell::tests::{board, settle};

/// Opens the Queue, selects `ids` and opens the confirmation.
fn select_and_open(cx: &mut VisualTestContext, ids: &[String]) {
    click(cx, QUEUE_NAV_ID);
    for id in ids {
        click(cx, item_id(id));
    }
    click(cx, SEND_ID);
}

fn mount_configured<'a>(
    cx: &'a mut TestAppContext,
    dir: &Path,
    sender: Option<Sender>,
) -> (Entity<CopilotAgents>, &'a mut VisualTestContext) {
    let config = Config {
        repos: ["example/one", "example/two"].map(str::to_owned).to_vec(),
        ..Config::default()
    };
    let credentials = subspace_framework::agent_tools::test_support::credentials(&config);
    let config = Arc::new(config);
    let config_file = dir.join("config.json");
    cx.update(|cx| {
        cx.set_global(subspace_framework::dashboard::Services {
            config,
            credentials,
            tools: Default::default(),
            search: None,
            config_file,
        });
    });
    mount(cx, dir, sender)
}

fn confirm_with_success<'a>(
    fixture: &Queued,
    cx: &'a mut TestAppContext,
) -> (Calls, &'a mut VisualTestContext) {
    let (sender, calls) = fake(Ok(task("test-only-task", "example/one")));
    let (_, cx) = confirmation(cx, fixture, sender);
    (calls, cx)
}

fn confirmation<'a>(
    cx: &'a mut TestAppContext,
    fixture: &Queued,
    sender: Sender,
) -> (Entity<CopilotAgents>, &'a mut VisualTestContext) {
    let (space, cx) = mount_configured(cx, fixture.dir.path(), Some(sender));
    select_and_open(cx, &fixture.ids);
    (space, cx)
}

/// The one task asked for holds the first two prompts, not the third, and
/// opens no pull request.
fn assert_one_task_of_a_and_b(calls: &Calls) {
    let calls = calls.lock().expect("calls").clone();
    assert_eq!(calls.len(), 1, "exactly one task");
    let (sent, scope): &(StartTask, TaskScope) = &calls[0];
    assert_eq!(sent.repo, "example/one");
    assert!(
        sent.prompt
            .starts_with("# Copilot task: 2 queued items in example/one")
    );
    assert!(sent.prompt.contains("Risk A") && sent.prompt.contains("Risk B"));
    assert!(!sent.prompt.contains("Risk C"));
    assert!(!sent.create_pull_request, "the switch was turned off");
    assert!(
        scope
            .configured_repos
            .iter()
            .any(|repo| repo == "example/one")
    );
}

/// The sent prompts' subjects link to the task; the kept one's does not.
fn assert_linked(dir: &Path) {
    let store = TaskStore::new(dir.join("copilot-agent-tasks.json"));
    for subject in ["risk-a", "risk-b"] {
        let refs = store.tasks(&format!("{KIND}:{subject}")).expect("refs");
        assert_eq!(refs.len(), 1, "{subject} links to the task");
        assert_eq!(refs[0].task_id, "test-only-task");
    }
    assert!(
        store
            .tasks(&format!("{KIND}:risk-c"))
            .expect("refs")
            .is_empty()
    );
}

/// The list shows again with the new task selected.
fn assert_task_selected(space: &Entity<CopilotAgents>, cx: &mut VisualTestContext) {
    assert!(!drawn(cx, DIALOG_ID));
    space.read_with(cx, |space, _| {
        assert!(!space.queue.showing, "the new task shows in the list");
        assert_eq!(
            space.list.selected().map(ToString::to_string),
            Some(cloud_key("test-only-task"))
        );
    });
}

#[gpui_kit::test]
fn a_sent_batch_is_one_task_and_leaves_the_queue(cx: &mut TestAppContext) {
    let fixture = queued(&[
        ("example/one", "Risk A"),
        ("example/one", "Risk B"),
        ("example/one", "Risk C"),
    ]);
    let (sender, calls) = fake(Ok(task("test-only-task", "example/one")));
    let (space, cx) = mount_configured(cx, fixture.dir.path(), Some(sender));
    select_and_open(cx, &fixture.ids[..2]);
    assert!(drawn(cx, DIALOG_ID), "the combined prompt shows first");
    assert!(drawn(cx, "github-copilot-agents-queue-prompt"));
    assert!(
        calls.lock().expect("calls").is_empty(),
        "nothing is sent yet"
    );

    click(cx, ALLOW_ID);
    click(cx, START_ID);
    assert_one_task_of_a_and_b(&calls);
    assert_eq!(ids_left(&fixture.queue), fixture.ids[2..]);
    assert_linked(fixture.dir.path());
    assert_task_selected(&space, cx);
}

#[gpui_kit::test]
fn reopening_queue_recovers_confirmed_links_without_another_send(cx: &mut TestAppContext) {
    let fixture = queued(&[("example/one", "Risk A"), ("example/one", "Risk B")]);
    let path = fixture.dir.path().join("copilot-agent-tasks.json");
    let (calls, cx) = confirm_with_success(&fixture, cx);
    fs::write(&path, "temporary invalid task store").unwrap();

    click(cx, START_ID);
    assert_eq!(calls.lock().unwrap().len(), 1);
    assert!(fixture.queue.items().unwrap().is_empty());
    assert_eq!(fixture.queue.remove(&fixture.ids).unwrap(), 0);
    assert!(TaskStore::new(path.clone()).all().is_err());

    fs::remove_file(path).unwrap();
    click(cx, QUEUE_NAV_ID);
    assert_linked(fixture.dir.path());
    assert_eq!(calls.lock().unwrap().len(), 1);
}

#[gpui_kit::test]
fn a_known_non_dispatch_releases_the_prompts_for_a_fresh_confirmation(cx: &mut TestAppContext) {
    let fixture = queued(&[("example/one", "Risk A")]);
    let (sender, calls) = fake(Err("Test-only refusal".into()));
    let (space, cx) = confirmation(cx, &fixture, sender);
    click(cx, START_ID);
    assert_eq!(calls.lock().expect("calls").len(), 1, "never retried");
    assert_eq!(fixture.queue.items().expect("items").len(), 1);
    assert!(drawn(cx, DIALOG_ID), "the dialog stays open");
    let error = space.read_with(cx, |space, _| {
        space
            .queue
            .confirm
            .as_ref()
            .and_then(|confirm| confirm.error.clone())
    });
    assert!(error.is_some_and(|error| error.contains("was not sent: Test-only refusal")));
    click(cx, START_ID);
    assert_eq!(
        calls.lock().expect("calls").len(),
        1,
        "a fresh confirmation is required"
    );

    click(cx, CANCEL_ID);
    assert!(!drawn(cx, DIALOG_ID));
    space.read_with(cx, |space, _| assert!(space.queue.showing));
    click(cx, SEND_ID);
    click(cx, START_ID);
    assert_eq!(calls.lock().expect("calls").len(), 2);
}

#[gpui_kit::test]
fn a_removed_prompt_in_the_confirmation_never_dispatches(cx: &mut TestAppContext) {
    let fixture = queued(&[("example/one", "Risk A")]);
    let (calls, cx) = confirm_with_success(&fixture, cx);
    assert_eq!(fixture.queue.remove(&fixture.ids).expect("remove"), 1);

    click(cx, START_ID);
    assert!(calls.lock().expect("calls").is_empty());
    assert!(drawn(cx, DIALOG_ID));
}

#[gpui_kit::test]
fn confirmed_result_settles_after_the_view_is_replaced(cx: &mut TestAppContext) {
    let fixture = queued(&[("example/one", "Risk A"), ("example/one", "Risk B")]);
    let (sender, calls) = fake(Ok(task("test-only-task", "example/one")));
    let (space, cx) = confirmation(cx, &fixture, sender);
    let weak = space.downgrade();
    drop(space);
    cx.update(|window, cx| {
        window.click(START_ID, cx);
        window.replace_root(cx, board);
    });
    settle(cx);

    assert!(weak.upgrade().is_none(), "the sending view was released");
    assert_eq!(calls.lock().expect("calls").len(), 1);
    assert!(ids_left(&fixture.queue).is_empty());
    assert_linked(fixture.dir.path());
    fixture
        .queue
        .add(NewPrompt {
            repo: "example/one".into(),
            source: "Test-only source".into(),
            subject: Some(format!("{KIND}:risk-a")),
            title: "Test-only item".into(),
            prompt: "Write a follow-up note.".into(),
        })
        .expect("the completed claim no longer holds this subject");
}

#[gpui_kit::test]
fn an_unknown_outcome_stays_held_and_cannot_be_sent_from_another_view(cx: &mut TestAppContext) {
    let fixture = queued(&[("example/one", "Risk A")]);
    let queue = fixture.queue.clone();
    let ids = fixture.ids.clone();
    let expected = queue.items().expect("items");
    let (fake_sender, calls) = fake(Err("Test-only ambiguous result".into()));
    let sender: Sender = Arc::new(move |start, scope, submission| {
        submission.begin_dispatch().expect("admission");
        assert!(
            queue.claim(&expected).is_err(),
            "a second view cannot claim"
        );
        assert_eq!(
            queue.remove(&ids).expect("remove"),
            0,
            "held during dispatch"
        );
        fake_sender(start, scope, submission)
    });
    let (space, cx) = confirmation(cx, &fixture, sender);
    click(cx, START_ID);
    click(cx, START_ID);

    let reopened = TaskQueue::new(fixture.dir.path().join("copilot-task-queue.json"));
    assert!(ids_left(&reopened).is_empty());
    assert_eq!(reopened.remove(&fixture.ids).expect("remove"), 0);
    assert_eq!(calls.lock().expect("calls").len(), 1);
    space.read_with(cx, |space, _| {
        let confirm = space.queue.confirm.as_ref().expect("confirmation");
        assert!(
            confirm
                .error
                .as_deref()
                .is_some_and(|error| error.contains("outcome is unknown"))
        );
    });
}

#[gpui_kit::test]
fn an_unregistered_subject_never_dispatches(cx: &mut TestAppContext) {
    let fixture = queued(&[]);
    let item = fixture
        .queue
        .add(NewPrompt {
            repo: "example/one".into(),
            source: "Test-only source".into(),
            subject: Some("unregistered-queue-test:1".into()),
            title: "Test-only item".into(),
            prompt: "Write a note.".into(),
        })
        .expect("add");
    let (sender, calls) = fake(Ok(task("test-only-task", "example/one")));
    let (_, cx) = mount_configured(cx, fixture.dir.path(), Some(sender));
    select_and_open(cx, std::slice::from_ref(&item.id));
    click(cx, START_ID);

    assert!(calls.lock().expect("calls").is_empty());
    assert_eq!(fixture.queue.items().expect("items"), [item]);
}
