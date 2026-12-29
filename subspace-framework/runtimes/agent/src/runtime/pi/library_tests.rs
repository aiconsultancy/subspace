#![cfg(unix)]
use super::process_tests::spawn_fake_chat;
use super::tests::test_actor;
use serde_json::{Value, json};
use subspace_agent_tools::Catalog;

fn state_record(session_id: &str, title: &str) -> Value {
    json!({
        "type": "response",
        "id": "startup-state",
        "command": "get_state",
        "success": true,
        "data": {
            "sessionId": session_id,
            "sessionFile": "/tmp/session-1.jsonl",
            "sessionName": title,
            "model": {"provider": "anthropic", "id": "sonnet"},
            "thinkingLevel": "low"
        }
    })
}

fn delta_record(chunk: &str) -> Value {
    json!({
        "type": "message_update",
        "assistantMessageEvent": {"type": "text_delta", "delta": chunk}
    })
}

#[tokio::test]
async fn streaming_deltas_skip_disk_writes_while_metadata_changes_persist() {
    let dir = tempfile::tempdir().unwrap();
    let (_script_dir, chat, _receiver) = spawn_fake_chat("#!/bin/sh\nsleep 5\n", 1).await;
    let mut actor = test_actor(dir.path(), Catalog::new(Vec::new()).unwrap());
    actor.chats.insert(1, chat);

    actor
        .receive_record(1, state_record("session-1", "Initial Title"))
        .await;
    let after_state = std::fs::read_to_string(&actor.files.library_file).unwrap();
    assert!(after_state.contains("Initial Title"));
    assert!(!actor.library.dirty);

    for chunk in ["hello", " ", "world", "!"] {
        actor.receive_record(1, delta_record(chunk)).await;
    }
    assert!(actor.library.dirty);
    assert_eq!(
        std::fs::read_to_string(&actor.files.library_file).unwrap(),
        after_state
    );

    actor
        .receive_record(
            1,
            json!({"type": "session_info_changed", "name": "Renamed Session"}),
        )
        .await;
    assert!(!actor.library.dirty);
    let after_rename = std::fs::read_to_string(&actor.files.library_file).unwrap();
    assert!(after_rename.contains("Renamed Session"));
    actor.shutdown().await;
}

#[tokio::test]
async fn turn_completion_and_shutdown_flush_dirty_library_state() {
    let dir = tempfile::tempdir().unwrap();
    let (_script_dir, chat, _receiver) = spawn_fake_chat("#!/bin/sh\nsleep 5\n", 1).await;
    let mut actor = test_actor(dir.path(), Catalog::new(Vec::new()).unwrap());
    actor.chats.insert(1, chat);

    actor
        .receive_record(1, state_record("session-2", "Turn Flush"))
        .await;
    let initial = std::fs::read_to_string(&actor.files.library_file).unwrap();

    actor.receive_record(1, delta_record("more")).await;
    assert!(actor.library.dirty);
    assert_eq!(
        std::fs::read_to_string(&actor.files.library_file).unwrap(),
        initial
    );

    actor
        .receive_record(1, json!({"type": "agent_settled"}))
        .await;
    assert!(!actor.library.dirty);

    actor.receive_record(1, delta_record("tail")).await;
    assert!(actor.library.dirty);
    actor.shutdown().await;
    assert!(!actor.library.dirty);
}
