//! The Queue view through the Space's own clicks, with a temporary queue
//! file and task store and a fake sender: no test can start a real task.

use std::path::Path;
use std::sync::{Arc, Mutex};

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Context, Entity, SharedString, TestAppContext, VisualTestContext, Window};
use subspace_framework::client_github::copilot_agents::{StartTask, Task, TaskScope};
use subspace_framework::core::copilot_agent_tasks::{TaskStore, register_subject_kind};
use subspace_framework::core::copilot_task_queue::{NewPrompt, TaskQueue};

use super::view::{
    CANCEL_ID, DIALOG_ID, QUEUE_INSPECTOR_ID, QUEUE_NAV_ID, QUEUE_PAGE_ID, REMOVE_ID, SEND_ID,
    item_id, repo_id,
};
use super::{Sender, groups, preview};
use crate::CopilotAgents;
use crate::shell::tests::{board, settle, start};

mod interaction_tests;

pub(super) const KIND: &str = "test-queue-kind";

pub(super) type Calls = Arc<Mutex<Vec<(StartTask, TaskScope)>>>;

fn add(queue: &TaskQueue, repo: &str, title: &str, prompt: &str) -> String {
    register_subject_kind(KIND).expect("test-only subject kind");
    queue
        .add(NewPrompt {
            repo: repo.into(),
            source: "Test-only risk".into(),
            subject: Some(format!("{KIND}:{}", title.to_lowercase().replace(' ', "-"))),
            title: title.into(),
            prompt: prompt.into(),
        })
        .expect("queued")
        .id
}

pub(super) fn task(id: &str, repo: &str) -> Task {
    Task {
        id: id.into(),
        repo: repo.into(),
        name: "Test-only combined task".into(),
        state: "queued".into(),
        html_url: String::new(),
        created_at: "2026-11-27T10:00:00Z".into(),
        updated_at: "2026-11-27T10:00:00Z".into(),
        pull_request: None,
        subject: None,
    }
}

/// A sender that records each call and answers `answer`.
pub(super) fn fake(answer: Result<Task, String>) -> (Sender, Calls) {
    let calls: Calls = Arc::default();
    let seen = calls.clone();
    let sender: Sender = Arc::new(move |start, scope, _| {
        seen.lock().expect("calls").push((start, scope));
        answer.clone()
    });
    (sender, calls)
}

/// The test board, reading the queue and task files in `dir`.
pub(super) fn mount<'a>(
    cx: &'a mut TestAppContext,
    dir: &Path,
    sender: Option<Sender>,
) -> (Entity<CopilotAgents>, &'a mut VisualTestContext) {
    start(cx);
    let queue = TaskQueue::new(dir.join("copilot-task-queue.json"));
    let store = TaskStore::new(dir.join("copilot-agent-tasks.json"));
    let (space, cx) = cx.add_window_view(move |window: &mut Window, cx: &mut Context<_>| {
        let mut space = board(window, cx);
        space.queue.store = Some(queue);
        space.queue.sender = sender;
        space.store = Some(Arc::new(store));
        space.load_queue(cx);
        space
    });
    settle(cx);
    (space, cx)
}

pub(super) fn click(cx: &mut VisualTestContext, id: impl Into<SharedString>) {
    let id = id.into();
    cx.update(|window, cx| window.click(id, cx));
    settle(cx);
}

pub(super) fn drawn(cx: &mut VisualTestContext, id: impl Into<SharedString>) -> bool {
    let id = id.into();
    cx.update(|window, _| window.try_find(id).is_some())
}

/// Whether Send as one task… opens the confirmation. It closes it again.
fn send_opens(cx: &mut VisualTestContext) -> bool {
    click(cx, SEND_ID);
    let open = drawn(cx, DIALOG_ID);
    if open {
        click(cx, CANCEL_ID);
    }
    open
}

fn queue_file(dir: &Path) -> TaskQueue {
    TaskQueue::new(dir.join("copilot-task-queue.json"))
}

/// A temporary queue file with one prompt for each `(repository, title)`,
/// and the ids of those prompts in order.
pub(super) struct Queued {
    pub(super) dir: tempfile::TempDir,
    pub(super) queue: TaskQueue,
    pub(super) ids: Vec<String>,
}

pub(super) fn queued(items: &[(&str, &str)]) -> Queued {
    let dir = tempfile::tempdir().expect("temporary directory");
    let queue = queue_file(dir.path());
    let ids = items
        .iter()
        .map(|(repo, title)| add(&queue, repo, title, &format!("# {title}\n\nFix {title}.")))
        .collect();
    Queued { dir, queue, ids }
}

/// The ids still in the queue file, in order.
pub(super) fn ids_left(queue: &TaskQueue) -> Vec<String> {
    queue
        .items()
        .expect("items")
        .into_iter()
        .map(|item| item.id)
        .collect()
}

#[gpui_kit::test]
fn the_queue_is_a_navigator_view_with_its_prompts_by_repository(cx: &mut TestAppContext) {
    let dir = tempfile::tempdir().expect("temporary directory");
    let queue = queue_file(dir.path());
    add(&queue, "example/one", "Risk A", "# A\n\nFix risk A.");
    add(&queue, "example/two", "Risk B", "# B\n\nFix risk B.");
    add(&queue, "example/one", "Risk C", "# C\n\nFix risk C.");
    let (space, cx) = mount(cx, dir.path(), None);
    assert!(drawn(cx, QUEUE_NAV_ID));
    assert!(!drawn(cx, QUEUE_PAGE_ID), "the list shows first");

    click(cx, QUEUE_NAV_ID);
    assert!(drawn(cx, QUEUE_PAGE_ID));
    assert!(drawn(cx, QUEUE_INSPECTOR_ID));
    assert!(drawn(cx, repo_id("example/one")));
    assert!(drawn(cx, repo_id("example/two")));
    let order = space.read_with(cx, |space, _| {
        groups(&space.queue.items)
            .into_iter()
            .map(|(repo, items)| (repo, items.len()))
            .collect::<Vec<_>>()
    });
    assert_eq!(
        order,
        [("example/one".into(), 2), ("example/two".into(), 1)]
    );
    cx.update(|window, _| {
        assert_eq!(
            window.find(repo_id("example/one")).label(),
            Some("Select all in example/one")
        );
    });

    click(cx, "github-copilot-agents-nav-view:all");
    assert!(!drawn(cx, QUEUE_PAGE_ID), "a view shows the list again");
    assert!(drawn(cx, "github-copilot-agents-toolbar"));
}

#[gpui_kit::test]
fn prompts_are_selected_one_by_one_or_by_repository(cx: &mut TestAppContext) {
    let fixture = queued(&[
        ("example/one", "Risk A"),
        ("example/one", "Risk B"),
        ("example/two", "Risk C"),
    ]);
    let [a, b, c] = <[String; 3]>::try_from(fixture.ids).expect("three ids");
    let (space, cx) = mount(cx, fixture.dir.path(), None);
    click(cx, QUEUE_NAV_ID);
    assert!(!send_opens(cx), "nothing selected yet");

    click(cx, item_id(&a));
    cx.update(|window, _| {
        assert_eq!(window.find(item_id(&a)).checked(), Some(true));
        assert_eq!(
            window.find(repo_id("example/one")).indeterminate(),
            Some(true)
        );
    });
    assert!(send_opens(cx));

    click(cx, repo_id("example/one"));
    let selected = space.read_with(cx, |space, _| space.queue.selected.clone());
    assert!(selected.contains(&a) && selected.contains(&b) && !selected.contains(&c));

    click(cx, item_id(&c));
    assert!(!send_opens(cx), "two repositories");
    assert!(drawn(cx, "github-copilot-agents-queue-why"));
    let why = space.read_with(cx, |space, _| {
        space.queue.combined().unwrap_err().to_string()
    });
    assert!(why.contains("example/one, example/two"), "{why}");

    click(cx, repo_id("example/one"));
    let selected = space.read_with(cx, |space, _| space.queue.selected.clone());
    assert_eq!(selected.into_iter().collect::<Vec<_>>(), [c]);
}

#[gpui_kit::test]
fn a_combined_prompt_over_the_limit_cannot_be_sent(cx: &mut TestAppContext) {
    let dir = tempfile::tempdir().expect("temporary directory");
    let queue = queue_file(dir.path());
    // Different text, so the second is not shared with the first.
    add(&queue, "example/one", "Risk A", &"a".repeat(40_000));
    add(&queue, "example/one", "Risk B", &"b".repeat(40_000));
    let (space, cx) = mount(cx, dir.path(), None);
    click(cx, QUEUE_NAV_ID);
    click(cx, repo_id("example/one"));
    assert!(!send_opens(cx));
    let why = space.read_with(cx, |space, _| {
        space.queue.combined().unwrap_err().to_string()
    });
    assert!(why.contains("Select fewer items"), "{why}");
}

#[gpui_kit::test]
fn remove_takes_only_the_selected_prompts_out_of_the_file(cx: &mut TestAppContext) {
    let fixture = queued(&[("example/one", "Risk A"), ("example/one", "Risk B")]);
    let [a, b] = <[String; 2]>::try_from(fixture.ids).expect("two ids");
    let (space, cx) = mount(cx, fixture.dir.path(), None);
    click(cx, QUEUE_NAV_ID);
    click(cx, item_id(&a));
    click(cx, REMOVE_ID);
    assert_eq!(ids_left(&fixture.queue), std::slice::from_ref(&b));
    space.read_with(cx, |space, _| {
        assert!(
            space.queue.selected.is_empty(),
            "the removed id leaves the selection"
        );
        assert_eq!(space.queue.items.len(), 1);
    });
    assert!(!drawn(cx, item_id(&a)));
    assert!(drawn(cx, item_id(&b)));
}

#[gpui_kit::test]
fn a_new_board_reads_the_same_queue(cx: &mut TestAppContext) {
    let fixture = queued(&[("example/one", "Risk A")]);
    let (_space, cx) = mount(cx, fixture.dir.path(), None);
    click(cx, QUEUE_NAV_ID);
    assert!(drawn(cx, item_id(&fixture.ids[0])));
}

#[test]
fn a_preview_is_the_first_line_of_text_cut_short() {
    assert_eq!(preview("# Title\n\n## Goal\n\nFix it.\nMore."), "Fix it.");
    assert_eq!(
        preview("# Title\n\nGenerated today.\n\n## Goal\n\nFix it."),
        "Fix it.",
        "the goal wins over the generated line"
    );
    assert_eq!(preview("# Title\n\nGenerated today."), "Generated today.");
    assert_eq!(preview("# Only headings"), "");
    let long = preview(&"word ".repeat(100));
    assert!(long.ends_with('…'));
    assert!(long.chars().count() <= 160);
}
