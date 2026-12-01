//! The draft agent tools, which Copilot chat, the MCP server and the
//! generated commands share: `tsx_read` and `tsx_write`. They exist only
//! while developer mode is on, and every call checks it again, so turning
//! it off in Settings stops them at once. They reach only the drafts folder
//! and read signed packages; they never touch packages, grants, trusted
//! roots or settings, so an agent cannot grant a capability, trust a root
//! or turn developer mode on.

mod read;
#[cfg(test)]
#[cfg(unix)]
mod tests;
mod write;

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;
use subspace_framework::agent_tools::{
    AgentTool, Invocation, ReadTool, ToolEnvironment, ToolSpec, WriteTool,
};

use crate::drafts::{Draft, Drafts, Name};
use crate::saved::{self, Saved};
use crate::store::Paths;

/// The tools for `environment`: none unless its config turns developer
/// mode on.
pub(crate) fn agent_tools(environment: &ToolEnvironment) -> Vec<Arc<dyn AgentTool>> {
    let Some(config_file) = environment.config_file.clone() else {
        return Vec::new();
    };
    if !saved::load(&config_file).developer_mode {
        return Vec::new();
    }
    let service = Arc::new(TsxTools { config_file });
    vec![
        Arc::new(ReadTool::new(read::spec(), service.clone())),
        Arc::new(InAppOnly(WriteTool::new(write::spec(), service))),
    ]
}

/// `tsx_write`, saying why a batch did not run: it needs approval in the
/// app, which the MCP server and the generated commands cannot give.
struct InAppOnly(WriteTool<TsxTools>);

#[async_trait::async_trait]
impl AgentTool for InAppOnly {
    fn spec(&self) -> &ToolSpec {
        self.0.spec()
    }

    async fn call(&self, invocation: Invocation) -> Result<Value, String> {
        let result = self.0.call(invocation).await?;
        if result["approved"] == Value::Bool(false) {
            return Err(NOT_APPROVED.into());
        }
        Ok(result)
    }
}

const NOT_APPROVED: &str = "Nothing ran: writing, testing and building a TSX draft needs a person to approve the batch in the app's own Copilot chat. MCP clients and the subspace tsx commands cannot approve it, even with --yes; they can create drafts and read them.";

pub(crate) struct TsxTools {
    config_file: PathBuf,
}

/// What a call works with: the files, the saved choices and the drafts.
struct Session {
    paths: Paths,
    saved: Saved,
    drafts: Drafts,
}

impl TsxTools {
    /// The session, if developer mode is still on.
    fn session(&self) -> Result<Session, String> {
        let saved = saved::load(&self.config_file);
        if !saved.developer_mode {
            return Err("Developer mode is off in Settings › TSX Spaces, so drafts and their tools are unavailable. Only the person using the app can turn it on.".into());
        }
        let paths = Paths::beside(&self.config_file);
        Ok(Session {
            drafts: Drafts::of(&paths),
            paths,
            saved,
        })
    }

    fn draft(&self, name: &str) -> Result<(Session, Draft), String> {
        let session = self.session()?;
        let draft = session.drafts.open(&Name::parse(name)?)?;
        Ok((session, draft))
    }
}
