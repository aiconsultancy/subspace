//! The `tsx_write` batch contract, validation and approval summary.

use serde::{Deserialize, Serialize};
use serde_json::json;
use subspace_framework::agent_tools::schema::{action, batch, text};
use subspace_framework::agent_tools::{Access, ApprovalPolicy, ToolSpec};

use crate::drafts::{FILE_MAX, Name, RelPath, Template};

const DESCRIPTION: &str = "Change TSX Spaces drafts. Writing, deleting, testing and building need a person's approval of each batch in the app's own Copilot chat; MCP clients and the subspace tsx commands can only create drafts. Create a draft from a template or a signed package, write or delete its files, run its headless tests, and build it. A build that passes reloads the draft where the app runs it. Read the host API with tsx_read first. Drafts are unsigned and stay in the app's drafts folder. This tool cannot grant capabilities, trust roots, change settings or touch signed packages; the person using the app does that in Settings. Only available while developer mode is on.";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Operation {
    CreateDraft {
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        template: Option<Template>,
        #[serde(default)]
        from_package: Option<String>,
    },
    WriteFile {
        draft: String,
        path: String,
        content: String,
    },
    DeleteFile {
        draft: String,
        path: String,
    },
    Test {
        draft: String,
    },
    Build {
        draft: String,
    },
}

pub(super) fn validate(operation: &Operation) -> Result<(), String> {
    match operation {
        Operation::CreateDraft {
            name,
            template,
            from_package,
        } => {
            if template.is_some() && from_package.is_some() {
                return Err("Give a template or from_package, not both.".into());
            }
            name.as_deref().map(Name::parse).transpose().map(|_| ())
        }
        Operation::WriteFile {
            draft,
            path,
            content,
        } => {
            Name::parse(draft)?;
            RelPath::parse(path)?;
            if content.len() > FILE_MAX {
                return Err(format!(
                    "{path} would be larger than {} KiB.",
                    FILE_MAX / 1024
                ));
            }
            Ok(())
        }
        Operation::DeleteFile { draft, path } => {
            Name::parse(draft)?;
            RelPath::parse(path).map(|_| ())
        }
        Operation::Test { draft } | Operation::Build { draft } => Name::parse(draft).map(|_| ()),
    }
}

pub(super) fn line(operation: &Operation) -> String {
    match operation {
        Operation::CreateDraft {
            name,
            template,
            from_package,
        } => format!(
            "Create the draft {} from {}",
            name.as_deref().unwrap_or("(a free name)"),
            from_package.as_deref().map_or_else(
                || format!("the {:?} template", template.unwrap_or(Template::Minimal)),
                |app_id| format!("the signed package {app_id}"),
            )
        ),
        Operation::WriteFile {
            draft,
            path,
            content,
        } => format!("Write {path} in {draft} ({} bytes)", content.len()),
        Operation::DeleteFile { draft, path } => format!("Delete {path} from {draft}"),
        Operation::Test { draft } => format!("Run the tests of {draft}"),
        Operation::Build { draft } => format!("Build {draft}, and reload it where it runs"),
    }
}

pub(crate) fn spec() -> ToolSpec {
    let draft = || ("draft", text(), true);
    ToolSpec {
        name: "tsx_write",
        title: "Change TSX Spaces drafts",
        description: DESCRIPTION,
        access: Access::Write,
        arguments: batch(&[
            action(
                "create_draft",
                "Create a draft from a template (minimal, system_monitor or shader) or from an installed signed package's source.",
                vec![
                    (
                        "name",
                        json!({"type":"string","pattern":"^[a-z][a-z0-9-]{0,39}$"}),
                        false,
                    ),
                    (
                        "template",
                        json!({"type":"string","enum":["minimal","system_monitor","shader"]}),
                        false,
                    ),
                    ("from_package", text(), false),
                ],
            ),
            action(
                "write_file",
                "Write one file of a draft, such as App.tsx or src/panel.tsx.",
                vec![
                    draft(),
                    ("path", text(), true),
                    (
                        "content",
                        json!({"type":"string","maxLength":FILE_MAX}),
                        true,
                    ),
                ],
            ),
            action(
                "delete_file",
                "Delete one file of a draft.",
                vec![draft(), ("path", text(), true)],
            ),
            action(
                "test",
                "Run the draft's headless tests with nsh test.",
                vec![draft()],
            ),
            action(
                "build",
                "Build the draft with nsh build; if it passes, the app reloads it where it runs.",
                vec![draft()],
            ),
        ]),
        approval: ApprovalPolicy::PerCall,
    }
}
