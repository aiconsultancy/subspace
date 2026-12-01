use std::sync::Arc;

use serde_json::{Value, json};
use subspace_framework::agent_tools::test_support::{RecordingApproval, environment};
use subspace_framework::agent_tools::{
    Access, AgentTool, ApprovalPolicy, Invocation, ToolEnvironment, Unmonitored, WriteService,
};
use subspace_framework::core::config::Config;

use super::TsxTools;
use super::agent_tools;
use super::write::Operation;
use crate::drafts::{Drafts, Name, Origin, Template};
use crate::store::Paths;
use crate::toolchain::fake_nsh;

/// A config file in a fresh folder, with developer mode `on`.
pub(super) fn config(on: bool) -> (tempfile::TempDir, std::path::PathBuf) {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("config.json");
    let text = json!({"tsxSpaces": {"settings": {"developerMode": on}, "permissions": {}}});
    std::fs::write(&file, text.to_string()).unwrap();
    (folder, file)
}

pub(super) fn tools_for(file: &std::path::Path) -> Vec<Arc<dyn AgentTool>> {
    let environment = ToolEnvironment {
        config_file: Some(file.to_path_buf()),
        ..environment(Config::default())
    };
    agent_tools(&environment)
}

pub(super) fn tool(tools: &[Arc<dyn AgentTool>], name: &str) -> Arc<dyn AgentTool> {
    tools
        .iter()
        .find(|tool| tool.spec().name == name)
        .unwrap()
        .clone()
}

pub(super) async fn call(
    tool: &Arc<dyn AgentTool>,
    arguments: Value,
    allow: bool,
) -> Result<Value, String> {
    tool.call(Invocation {
        arguments,
        approval: Arc::new(RecordingApproval::new(allow)),
        monitor: Arc::new(Unmonitored),
    })
    .await
}

pub(super) fn writes(operations: Value) -> Value {
    json!({ "operations": operations })
}

#[test]
fn with_developer_mode_off_no_draft_tool_is_offered() {
    let (_folder, file) = config(false);
    assert!(tools_for(&file).is_empty());
    let (_folder, file) = config(true);
    let tools = tools_for(&file);
    let names: Vec<&str> = tools.iter().map(|tool| tool.spec().name).collect();
    assert_eq!(names, ["tsx_read", "tsx_write"]);
    let write = tool(&tools, "tsx_write");
    assert_eq!(write.spec().access, Access::Write);
    assert_eq!(write.spec().approval, ApprovalPolicy::PerCall);
}

#[test]
fn an_approved_batch_cannot_write_a_draft_recreated_after_preflight() {
    let (_folder, file) = config(true);
    let service = TsxTools {
        config_file: file.clone(),
    };
    let paths = Paths::beside(&file);
    let drafts = Drafts::of(&paths);
    let old = drafts
        .create(
            &Name::parse("target").unwrap(),
            Origin::Template(Template::Minimal),
        )
        .unwrap();
    let operations = [Operation::WriteFile {
        draft: "target".into(),
        path: "App.tsx".into(),
        content: "approved contents".into(),
    }];
    let prepared = service.preflight(&operations).unwrap();
    drafts.delete(&paths, &old).unwrap();
    let replacement = drafts
        .create(
            &Name::parse("target").unwrap(),
            Origin::Template(Template::Minimal),
        )
        .unwrap();

    let result = service.write(0, &operations[0], &prepared);
    let source = replacement
        .read(&crate::drafts::RelPath::parse("App.tsx").unwrap())
        .unwrap();

    assert!(result.is_err());
    assert_ne!(replacement.identity.install, old.identity.install);
    assert_ne!(source, "approved contents");
}

#[tokio::test]
async fn turning_developer_mode_off_stops_the_tools_at_once() {
    let (_folder, file) = config(true);
    let tools = tools_for(&file);
    std::fs::write(&file, json!({"tsxSpaces": {"settings": {}}}).to_string()).unwrap();
    let read = call(
        &tool(&tools, "tsx_read"),
        json!({"action": "overview"}),
        true,
    )
    .await;
    assert!(read.unwrap_err().contains("Developer mode is off"));
    let write = call(
        &tool(&tools, "tsx_write"),
        writes(json!([{"action": "create_draft", "name": "x"}])),
        true,
    )
    .await;
    assert!(write.unwrap_err().contains("Developer mode is off"));
    assert!(Drafts::of(&Paths::beside(&file)).list().is_empty());
}

#[path = "tests/batches.rs"]
mod batches;
