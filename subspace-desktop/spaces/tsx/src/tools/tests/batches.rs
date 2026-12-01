use std::sync::Arc;

use serde_json::{Value, json};
use subspace_framework::agent_tools::{AgentTool, Approval, Invocation, Unattended, Unmonitored};

use super::{Drafts, Name, fake_nsh};
use super::{call, config, tool, tools_for, writes};
use crate::store::Paths;

#[cfg(target_os = "macos")]
#[tokio::test]
async fn an_agent_writes_a_panel_tests_and_builds_it_without_touching_settings() {
    fake_nsh();
    let (_folder, file) = config(true);
    let before = std::fs::read(&file).unwrap();
    let tools = tools_for(&file);
    let write = tool(&tools, "tsx_write");
    let result = call(
        &write,
        writes(json!([
            {"action": "create_draft", "name": "cpu"},
            {"action": "write_file", "draft": "cpu", "path": "App.tsx", "content": "mount(Panel)"},
            {"action": "test", "draft": "cpu"},
            {"action": "build", "draft": "cpu"},
        ])),
        true,
    )
    .await
    .unwrap();
    let text = result.to_string();
    assert!(text.contains("\"passed\":true"), "{text}");
    let read = tool(&tools, "tsx_read");
    let file_text = call(
        &read,
        json!({"action": "read_file", "draft": "cpu", "path": "App.tsx"}),
        true,
    )
    .await
    .unwrap();
    assert_eq!(file_text["content"], "mount(Panel)");
    let output = call(&read, json!({"action": "output", "draft": "cpu"}), true)
        .await
        .unwrap();
    assert!(
        output["output"]["build"]
            .as_str()
            .unwrap()
            .starts_with("Build passed")
    );
    // No setting, root or grant changed.
    assert_eq!(std::fs::read(&file).unwrap(), before);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn build_and_test_errors_come_back_to_the_agent() {
    fake_nsh();
    let (_folder, file) = config(true);
    let tools = tools_for(&file);
    let write = tool(&tools, "tsx_write");
    let result = call(
        &write,
        writes(json!([
            {"action": "create_draft", "name": "broken"},
            {"action": "write_file", "draft": "broken", "path": "App.tsx", "content": "BROKEN FAILTEST"},
            {"action": "build", "draft": "broken"},
            {"action": "test", "draft": "broken"},
        ])),
        true,
    )
    .await
    .unwrap();
    let text = result.to_string();
    assert!(text.contains("App.tsx:1:1 error: BROKEN"), "{text}");
    assert!(text.contains("1 failed"), "{text}");
    assert!(text.contains("\"passed\":false"), "{text}");
}

#[tokio::test]
async fn paths_outside_a_draft_and_denied_batches_write_nothing() {
    let (folder, file) = config(true);
    let tools = tools_for(&file);
    let write = tool(&tools, "tsx_write");
    for path in ["../escape.tsx", "/tmp/escape.tsx", ".nsh/out/bundle.js"] {
        let refused = call(
            &write,
            writes(json!([{"action": "write_file", "draft": "x", "path": path, "content": "x"}])),
            true,
        )
        .await;
        assert!(refused.is_err(), "{path}");
    }
    let denied = call(
        &write,
        writes(json!([{"action": "create_draft", "name": "nope"}])),
        false,
    )
    .await
    .unwrap_err();
    assert!(denied.contains("Nothing ran"), "{denied}");
    assert!(
        Drafts::of(&Paths::beside(&file))
            .open(&Name::parse("nope").unwrap())
            .is_err()
    );
    assert!(!folder.path().join("escape.tsx").exists());
}

#[test]
fn no_draft_tool_action_can_grant_trust_or_change_settings() {
    let (_folder, file) = config(true);
    for tool in tools_for(&file) {
        let names = tool.spec().arguments.action_names();
        for name in names {
            for forbidden in [
                "grant",
                "permission",
                "trust",
                "root",
                "setting",
                "install",
                "remove_package",
                "developer",
            ] {
                assert!(
                    !name.contains(forbidden),
                    "{} offers {name}",
                    tool.spec().name
                );
            }
        }
    }
}

/// The MCP server and the generated commands approve as [`Unattended`]
/// does: every batch, but never in the app.
async fn call_unattended(tool: &Arc<dyn AgentTool>, operations: Value) -> Result<Value, String> {
    let approval: Arc<dyn Approval> = Arc::new(Unattended);
    tool.call(Invocation {
        arguments: writes(operations),
        approval,
        monitor: Arc::new(Unmonitored),
    })
    .await
}

#[tokio::test]
async fn without_a_person_in_the_app_nothing_is_written_tested_or_built() {
    fake_nsh();
    let (_folder, file) = config(true);
    let tools = tools_for(&file);
    let write = tool(&tools, "tsx_write");
    let created = call_unattended(&write, json!([{"action": "create_draft", "name": "cpu"}])).await;
    assert!(created.is_ok(), "{created:?}");
    let draft = Drafts::of(&Paths::beside(&file))
        .open(&Name::parse("cpu").unwrap())
        .unwrap();
    let before = draft
        .read(&crate::drafts::RelPath::parse("App.tsx").unwrap())
        .unwrap();
    for operation in [
        json!({"action": "write_file", "draft": "cpu", "path": "App.tsx", "content": "changed"}),
        json!({"action": "delete_file", "draft": "cpu", "path": "App.tsx"}),
        json!({"action": "test", "draft": "cpu"}),
        json!({"action": "build", "draft": "cpu"}),
    ] {
        let refused = call_unattended(&write, json!([operation]))
            .await
            .unwrap_err();
        assert!(
            refused.contains("approve the batch in the app"),
            "{refused}"
        );
    }
    assert_eq!(
        draft
            .read(&crate::drafts::RelPath::parse("App.tsx").unwrap())
            .unwrap(),
        before
    );
    assert!(!draft.dir.join(".nsh").exists());
}

#[tokio::test]
async fn an_agent_cannot_ask_nsh_for_native_code() {
    let (_folder, file) = config(true);
    let tools = tools_for(&file);
    let write = tool(&tools, "tsx_write");
    call(
        &write,
        writes(json!([{"action": "create_draft", "name": "n"}])),
        true,
    )
    .await
    .unwrap();
    for (path, content) in [
        ("nsh.json", r#"{"name":"n","rust":["native"]}"#),
        ("nsh.json", r#"{"name":"n","root":"native"}"#),
        ("nsh.json", r#"{"name":"n","dependencies":{"acme":"1"}}"#),
        ("build.rs", "fn main() {}"),
        ("native/Cargo.toml", "[package]"),
        ("mise.toml", "[tools]"),
        ("package.json", "{}"),
        ("NSH.JSON", r#"{"name":"n","rust":["native"]}"#),
    ] {
        let refused = call(
            &write,
            writes(
                json!([{"action": "write_file", "draft": "n", "path": path, "content": content}]),
            ),
            true,
        )
        .await;
        let failed = refused
            .as_ref()
            .map_or(true, |result| result["results"][0]["success"] == false);
        assert!(failed, "{path}: {refused:?}");
    }
    let draft = Drafts::of(&Paths::beside(&file))
        .open(&Name::parse("n").unwrap())
        .unwrap();
    let manifest = draft
        .read(&crate::drafts::RelPath::parse("nsh.json").unwrap())
        .unwrap();
    assert!(!manifest.contains("rust"), "{manifest}");
    assert!(!draft.dir.join("build.rs").exists());
}
