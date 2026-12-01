use std::sync::Arc;

use gpui_kit::{Context, Window};
use subspace_framework::client_github::copilot_agents::Task;
use subspace_framework::core::copilot_agent_tasks::{TaskRef, TaskStore, register_subject_kind};

use crate::shell::tests::{board, start};
use crate::watch;

const SUBJECT_KIND: &str = "queue-send-display-test";

#[gpui_kit::test]
fn sent_task_loads_saved_monitoring_and_seeds_its_initial_state(cx: &mut gpui_kit::TestAppContext) {
    register_subject_kind(SUBJECT_KIND).expect("test-only subject kind");
    start(cx);
    let directory = tempfile::tempdir().expect("temporary directory");
    let store = TaskStore::new(directory.path().join("tasks.json"));
    store
        .record(
            &format!("{SUBJECT_KIND}:risk"),
            TaskRef {
                repo: "example/one".into(),
                task_id: "sent-task".into(),
                created_at: "2026-11-27T10:00:00Z".into(),
                monitor: true,
            },
        )
        .expect("record monitoring reference");
    let saved = store.all().map_err(|error| error.to_string());
    let store = Arc::new(store);
    let (space, cx) = cx.add_window_view(move |window: &mut Window, cx: &mut Context<_>| {
        let mut space = board(window, cx);
        space.store = Some(store);
        space
    });

    space.update(cx, |space, cx| space.show_sent_task(task(), saved, cx));

    space.read_with(cx, |space, _| {
        let row = space.row("cloud:sent-task").expect("sent task row");
        assert!(row.monitor, "the persisted monitor choice is applied");
        assert_eq!(
            watch::alert(space.previous.get("sent-task"), "completed"),
            Some(subspace_framework::core::task_state::AlertKind::Completed),
            "the confirmed initial state becomes the alert baseline"
        );
    });
}

fn task() -> Task {
    Task {
        id: "sent-task".into(),
        repo: "example/one".into(),
        name: "Test-only sent task".into(),
        state: "in_progress".into(),
        html_url: String::new(),
        created_at: "2026-11-27T10:00:00Z".into(),
        updated_at: "2026-11-27T10:00:00Z".into(),
        pull_request: None,
        subject: None,
    }
}
