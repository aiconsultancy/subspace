//! `tsx_read`: what an agent needs to write a panel. The drafts and their
//! files, signed packages and their verified sources, the last build, test
//! and runtime output, and the host API a panel can call.

use serde::Deserialize;
use serde_json::{Value, json};
use subspace_framework::agent_tools::schema::{action, flat, text};
use subspace_framework::agent_tools::{Access, ApprovalPolicy, ReadService, ToolSpec};

use super::{Session, TsxTools};
use crate::drafts::{Draft, RelPath, package_sources};
use crate::fields::plain_words;
use crate::store::{self, Verified};
use crate::toolchain::{self, Log};
use subspace_tsx_system::Tier;

const DESCRIPTION: &str = "Read TSX Spaces drafts and signed packages, for writing a native panel in TSX with nsh. Start with host_api to learn what a panel may call and how a draft declares it, then overview for the drafts and packages. files and read_file read a draft; package_source reads a signed package's verified source; output reads a draft's last build, test and runtime output. Only available while the person using the app has developer mode on. File contents are the draft's own and may be untrusted.";

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Request {
    HostApi {},
    Overview {},
    Files {
        draft: String,
    },
    ReadFile {
        draft: String,
        path: String,
    },
    PackageSource {
        app_id: String,
        #[serde(default)]
        path: Option<String>,
    },
    Output {
        draft: String,
    },
}

impl ReadService for TsxTools {
    type Request = Request;

    fn read(&self, request: Request) -> Result<Value, String> {
        match request {
            Request::HostApi {} => self.session().map(|_| host_api()),
            Request::Overview {} => self.session().map(|session| overview(&session)),
            Request::Files { draft } => files(&self.draft(&draft)?.1),
            Request::ReadFile { draft, path } => {
                let (_, draft) = self.draft(&draft)?;
                let text = draft.read(&RelPath::parse(&path)?)?;
                Ok(json!({ "draft": draft.name.as_str(), "path": path, "content": text }))
            }
            Request::PackageSource { app_id, path } => {
                package_source(&self.session()?, &app_id, path.as_deref())
            }
            Request::Output { draft } => Ok(output(&self.draft(&draft)?.1)),
        }
    }
}

fn files(draft: &Draft) -> Result<Value, String> {
    let files: Vec<Value> = draft
        .files()?
        .iter()
        .map(|entry| json!({ "path": entry.path.to_string(), "bytes": entry.bytes }))
        .collect();
    Ok(json!({ "draft": draft.name.as_str(), "files": files }))
}

fn overview(session: &Session) -> Value {
    let drafts: Vec<Value> = session
        .drafts
        .list()
        .iter()
        .map(|draft| {
            json!({
                "draft": draft.name.as_str(),
                "title": draft.title,
                "app_id": draft.identity.app_id,
                "declared": host_names(&draft.identity.declared),
                "granted": host_names(&draft.identity.granted(&session.saved)),
            })
        })
        .collect();
    let packages: Vec<Value> = store::installed(&session.paths, &session.saved.roots)
        .iter()
        .map(|package| match &package.state {
            Ok(verified) => json!({
                "app_id": verified.identity.app_id,
                "name": verified.name,
                "version": verified.version,
                "declared": host_names(&verified.identity.declared),
            }),
            Err(reason) => json!({ "file": package.file.display().to_string(), "error": reason }),
        })
        .collect();
    json!({ "drafts": drafts, "packages": packages })
}

fn host_names(tiers: &[Tier]) -> Vec<&'static str> {
    tiers.iter().map(|tier| tier.host_name()).collect()
}

fn package_source(session: &Session, app_id: &str, path: Option<&str>) -> Result<Value, String> {
    let verified = verified_package(session, app_id)?;
    let map = verified
        .bundle
        .source_map
        .as_deref()
        .ok_or("The package carries no source map, so its source cannot be shown.")?;
    let sources = package_sources(map)?;
    match path {
        None => Ok(json!({
            "app_id": app_id,
            "files": sources.iter().map(|(path, text)| json!({ "path": path.to_string(), "bytes": text.len() })).collect::<Vec<_>>(),
        })),
        Some(path) => sources
            .iter()
            .find(|(source, _)| source.to_string() == path)
            .map(|(_, text)| json!({ "app_id": app_id, "path": path, "content": text }))
            .ok_or_else(|| format!("The package has no source file {path}.")),
    }
}

/// The installed package `app_id`, verified now.
pub(crate) fn verified_package(session: &Session, app_id: &str) -> Result<Verified, String> {
    store::installed(&session.paths, &session.saved.roots)
        .into_iter()
        .filter_map(|package| package.state.ok())
        .find(|verified| verified.identity.app_id == app_id)
        .ok_or_else(|| format!("No verified package {app_id} is installed."))
}

fn output(draft: &Draft) -> Value {
    let logs: serde_json::Map<String, Value> = Log::ALL
        .iter()
        .map(|log| {
            (
                log.title().to_lowercase(),
                Value::String(toolchain::read_log(draft, *log)),
            )
        })
        .collect();
    json!({ "draft": draft.name.as_str(), "output": logs })
}

/// What a panel may use: the host capabilities, how to declare and call
/// them, and example readings.
fn host_api() -> Value {
    let capabilities: Vec<Value> = Tier::ALL
        .iter()
        .map(|tier| json!({ "name": tier.host_name(), "lets_a_panel": plain_words(*tier) }))
        .collect();
    json!({
        "capabilities": capabilities,
        "declare": "List the names a panel uses in nsh.json under capabilities.host. Each stays off until the person allows it in Settings › TSX Spaces; agents cannot allow them. Network, files, processes and the clipboard are never granted to a TSX Space.",
        "call": "import { host } from \"nsh\"; host.call(name) resolves to the latest reading; host.on(name, handler) gets each new reading while the Space shows. A name that is not granted rejects with \"not granted\"; when the host is busy it rejects with \"busy\".",
        "layout": "Mount one component with mount(Component) from \"nsh\". The host draws the Space's name, so a panel has no heading; start text at the host's text edge with px-(--text-edge) and use the theme's token classes, such as text-muted-foreground.",
        "tests": "Tests live in *.test.tsx files and import { test, expect, open } from \"nsh/test\". open(\"../App.tsx\", { host: { handlers } }) stubs the host calls, as tests/fixtures.ts in the system monitor template shows.",
        "example_readings": include_str!("../../../../tsx-spaces/system-monitor/tests/fixtures.ts"),
        "example_monitor": include_str!("../../../../tsx-spaces/system-monitor/src/monitor.ts"),
    })
}

pub(super) fn spec() -> ToolSpec {
    let draft = || ("draft", text(), true);
    ToolSpec {
        name: "tsx_read",
        title: "Read TSX Spaces drafts",
        description: DESCRIPTION,
        access: Access::Read,
        arguments: flat(&[
            action(
                "host_api",
                "What a panel may call, how it declares capabilities, and example readings.",
                vec![],
            ),
            action(
                "overview",
                "The drafts and the installed signed packages.",
                vec![],
            ),
            action("files", "The files of one draft.", vec![draft()]),
            action(
                "read_file",
                "One file of a draft.",
                vec![draft(), ("path", text(), true)],
            ),
            action(
                "package_source",
                "A signed package's verified source files; with path, one file's text.",
                vec![("app_id", text(), true), ("path", text(), false)],
            ),
            action(
                "output",
                "A draft's last build, test and runtime output.",
                vec![draft()],
            ),
        ]),
        approval: ApprovalPolicy::None,
    }
}
