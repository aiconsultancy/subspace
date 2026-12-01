//! `tsx_write`: create a draft, write or delete its files, run its tests and
//! build it. A build that passes reloads the draft where the app runs it.
//! Every operation stays inside the drafts folder; none touches a signed
//! package, a grant, a trusted root or a setting.

use std::collections::BTreeMap;
use std::sync::Mutex;

use serde_json::{Value, json};
use subspace_framework::agent_tools::{CallMonitor, Unmonitored, WriteService};

use super::TsxTools;
use super::read::verified_package;
use crate::drafts::{Draft, Name, Origin, RelPath, Template};
use crate::toolchain;

mod schema;
#[cfg(test)]
#[cfg(unix)]
mod tests;

pub(crate) use schema::Operation;
pub(super) use schema::spec;

impl WriteService for TsxTools {
    type Operation = Operation;
    type Prepared = Prepared;

    /// Writing, testing and building run nsh on what an agent wrote, so a
    /// person approves each batch in the app. Creating a draft from a
    /// template or a signed package does not.
    fn requires_app_approval(&self, operations: &[Operation]) -> bool {
        operations
            .iter()
            .any(|operation| !matches!(operation, Operation::CreateDraft { .. }))
    }

    fn validate(&self, operations: &[Operation]) -> Result<(), String> {
        operations.iter().try_for_each(schema::validate)
    }

    fn preflight(&self, operations: &[Operation]) -> Result<Prepared, String> {
        let session = self.session()?;
        let mut created = BTreeMap::new();
        let mut bindings = Vec::with_capacity(operations.len());
        for (index, operation) in operations.iter().enumerate() {
            let binding = match operation {
                Operation::CreateDraft {
                    name: Some(name), ..
                } => {
                    created.insert(name.clone(), index);
                    Binding::Create
                }
                Operation::WriteFile { draft, .. }
                | Operation::DeleteFile { draft, .. }
                | Operation::Test { draft }
                | Operation::Build { draft } => match created.get(draft) {
                    Some(index) => Binding::Created(*index),
                    None => Binding::Existing(Box::new(session.drafts.open(&Name::parse(draft)?)?)),
                },
                Operation::CreateDraft { name: None, .. } => Binding::Create,
            };
            bindings.push(binding);
        }
        Ok(Prepared {
            bindings,
            created: Mutex::new(BTreeMap::new()),
        })
    }

    fn describe(&self, operations: &[Operation], _prepared: &Prepared) -> String {
        let lines: Vec<String> = operations.iter().map(schema::line).collect();
        format!(
            "\n\nIn the app's drafts folder, unsigned:\n{}",
            lines.join("\n")
        )
    }

    fn write(
        &self,
        index: usize,
        operation: &Operation,
        prepared: &Prepared,
    ) -> Result<Value, String> {
        self.write_monitored(index, operation, prepared, &Unmonitored)
    }

    fn write_monitored(
        &self,
        index: usize,
        operation: &Operation,
        prepared: &Prepared,
        monitor: &dyn CallMonitor,
    ) -> Result<Value, String> {
        self.check_admission(monitor)?;
        match operation {
            Operation::CreateDraft {
                name,
                template,
                from_package,
            } => {
                let (value, draft) =
                    self.create(name.as_deref(), *template, from_package.as_deref(), monitor)?;
                prepared
                    .created
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .insert(index, draft);
                Ok(value)
            }
            Operation::WriteFile {
                draft,
                path,
                content,
            } => {
                prepared_draft(prepared, index, draft)?.write_guarded(
                    &RelPath::parse(path)?,
                    content,
                    || self.check_admission(monitor),
                )?;
                Ok(json!({ "draft": draft, "written": path, "bytes": content.len() }))
            }
            Operation::DeleteFile { draft, path } => {
                prepared_draft(prepared, index, draft)?
                    .delete_file_guarded(&RelPath::parse(path)?, || {
                        self.check_admission(monitor)
                    })?;
                Ok(json!({ "draft": draft, "deleted": path }))
            }
            Operation::Test { draft } => Ok(outcome(
                draft,
                &toolchain::test_guarded(&prepared_draft(prepared, index, draft)?, || {
                    self.check_admission(monitor)
                }),
            )),
            Operation::Build { draft } => Ok(outcome(
                draft,
                &toolchain::build_guarded(&prepared_draft(prepared, index, draft)?, || {
                    self.check_admission(monitor)
                }),
            )),
        }
    }
}

pub(crate) struct Prepared {
    bindings: Vec<Binding>,
    created: Mutex<BTreeMap<usize, Draft>>,
}

enum Binding {
    Create,
    Existing(Box<Draft>),
    Created(usize),
}

fn prepared_draft(prepared: &Prepared, index: usize, name: &str) -> Result<Draft, String> {
    let draft = match prepared.bindings.get(index) {
        Some(Binding::Existing(draft)) => Some(draft.as_ref().clone()),
        Some(Binding::Created(create)) => prepared
            .created
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(create)
            .cloned(),
        Some(Binding::Create) | None => None,
    };
    draft
        .filter(|draft| draft.name.as_str() == name)
        .ok_or_else(|| {
            format!("Draft {name} was not bound for operation {index} during preflight.")
        })
}

impl TsxTools {
    fn check_admission(&self, monitor: &dyn CallMonitor) -> Result<(), String> {
        self.session()?;
        if monitor.cancelled() {
            return Err("The tool call was cancelled before the operation could start.".into());
        }
        Ok(())
    }

    fn create(
        &self,
        name: Option<&str>,
        template: Option<Template>,
        from_package: Option<&str>,
        monitor: &dyn CallMonitor,
    ) -> Result<(Value, Draft), String> {
        let session = self.session()?;
        let origin = match from_package {
            Some(app_id) => {
                let verified = verified_package(&session, app_id)?;
                Origin::Package {
                    name: verified.name.clone(),
                    source_map: verified
                        .bundle
                        .source_map
                        .as_deref()
                        .ok_or("The package carries no source to fork.")?
                        .to_owned(),
                    host: crate::grant::Identity::all_host_names()
                        .into_iter()
                        .filter(|name| {
                            verified
                                .identity
                                .declared
                                .iter()
                                .any(|tier| tier.host_name() == name)
                        })
                        .collect(),
                }
            }
            None => Origin::Template(template.unwrap_or(Template::Minimal)),
        };
        let name = match name {
            Some(name) => Name::parse(name)?,
            None => session.drafts.free_name(from_package.unwrap_or("panel"))?,
        };
        let draft = session
            .drafts
            .create_guarded(&name, origin, || self.check_admission(monitor))?;
        let value = json!({
            "draft": draft.name.as_str(),
            "app_id": draft.identity.app_id,
            "files": draft.files()?.iter().map(|entry| entry.path.to_string()).collect::<Vec<_>>(),
        });
        Ok((value, draft))
    }
}

fn outcome(draft: &str, outcome: &toolchain::Outcome) -> Value {
    json!({ "draft": draft, "passed": outcome.passed, "output": outcome.output })
}
