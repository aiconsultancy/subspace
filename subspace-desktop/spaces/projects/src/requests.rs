//! Background reads and writes for the current project.

mod read;
mod scoped;
pub(crate) use read::transient_read;
pub(crate) use scoped::ProjectScope;

#[cfg(test)]
pub(crate) use scoped::STAND_IN;
#[cfg(test)]
mod tests;

use gpui_kit::{AppContext as _, Context, Window};
use subspace_api_client::projects::{PlanningProject, PlanningWriteError};
use subspace_api_client::{Client, Error, signed_in_generation};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use crate::{Projects, Record, Write, editor};

// qual:allow(coupling, oi) reason: "The I/O methods bind background requests to the Space's selected account and project."
impl Projects {
    fn publish_project_cache(&mut self, cx: &mut Context<Self>) {
        // This cache has one revision for the Projects scope. Publishing either
        // response invalidates permits for both retained views.
        if self.directory_task.is_some()
            || self.record_task.is_some()
            || self.cache_task.is_some()
            || (self.pending_directory_cache.is_empty() && self.pending_record_cache.is_empty())
            || self
                .retained_directory
                .iter()
                .any(|row| row.current().is_some())
            || self
                .retained
                .as_ref()
                .and_then(|record| record.current())
                .is_some()
        {
            return;
        }
        let directory = std::mem::take(&mut self.pending_directory_cache);
        let record = std::mem::take(&mut self.pending_record_cache);
        let account = self.account;
        let publish = cx.background_spawn(async move {
            directory.publish();
            record.publish();
        });
        self.cache_task = Some(cx.spawn(async move |this, cx| {
            publish.await;
            _ = this.update(cx, |this, cx| {
                if this.account == account {
                    this.cache_task = None;
                    this.publish_project_cache(cx);
                }
            });
        }));
    }

    pub(super) fn may_write(&self) -> bool {
        !self.milestones_stale
            && self
                .writable_record()
                .is_some_and(|record| record.project.can_edit_work() && record.milestones.is_ok())
    }

    pub(super) fn editable_project(&self) -> Option<&PlanningProject> {
        let project = &self.writable_record()?.project;
        (project.can_manage_settings() && project.version.is_some()).then_some(project)
    }

    pub(super) fn retain_latest_project(&mut self, project: &PlanningProject) {
        if let Some(Ok(record)) = &mut self.record
            && record.project.id == project.id
            && record.project.version < project.version
        {
            record.project = project.clone();
        }
    }

    fn writable_record(&self) -> Option<&Record> {
        let ready = !self.blocked_write
            && self.directory_task.is_none()
            && self.record_task.is_none()
            && self.write_task.is_none()
            && self.visible_record().is_some();
        ready
            .then_some(self.record.as_ref()?.as_ref().ok()?)
            .filter(|record| self.in_scope(&record.project) && !record.project.archived)
    }

    pub(super) fn send(&mut self, write: Write, window: &mut Window, cx: &mut Context<Self>) {
        let ready = match write {
            Write::Project(_) => self.editable_project().is_some(),
            _ => self.may_write(),
        };
        if !ready || self.account != signed_in_generation() {
            return;
        }
        let Some(id) = self.selected.clone() else {
            return;
        };
        let account = self.account;
        let initiative = self.initiative_id.clone();
        let send = cx.background_spawn(async move {
            let client = Client::new()?;
            if account != signed_in_generation() {
                return Err(PlanningWriteError::Read(Error::SignInNeeded));
            }
            if let Some(initiative) = initiative {
                let current = client.planning_project(&id)?;
                if !current.directly_accessible()
                    && current.initiative_id.as_ref() != Some(&initiative)
                {
                    return Err(PlanningWriteError::Conflict);
                }
            }
            match write {
                Write::Project(fields) => client.change_project(&id, &fields),
                Write::Add(fields) => client.add_milestone(&id, &fields),
                Write::Change(row, change) => client.change_milestone(&id, &row, change),
            }
        });
        self.error = None;
        if let Some(editor::Editor::Project(form)) = &self.editor {
            form.set_busy(true, cx);
        }
        self.write_task = Some(cx.spawn_in(window, async move |this, cx| {
            let result = send.await;
            _ = this.update_in(cx, |this, window, cx| {
                if signed_in_generation() == account {
                    this.finish_write(result, window, cx);
                }
            });
        }));
        cx.notify();
    }

    fn finish_write(
        &mut self,
        result: Result<(), PlanningWriteError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.write_task = None;
        if let Some(editor::Editor::Project(form)) = &self.editor {
            form.set_busy(false, cx);
        }
        let previous = self.selected.clone();
        match result {
            Ok(()) => {
                if self.editor.take().is_some() {
                    self.focus.focus(window, cx);
                }
                self.blocked_write = true;
                self.reconcile_selection(cx);
                if self.selected == previous {
                    self.read_record(cx);
                }
            }
            Err(error) => {
                self.blocked_write = matches!(
                    error,
                    PlanningWriteError::Conflict | PlanningWriteError::Unconfirmed
                );
                self.reconcile_selection(cx);
                if self.selected == previous {
                    self.error = Some(error.to_string());
                } else {
                    cx.emit(DashboardEvent::Toast(Toast::error(error.to_string())));
                }
            }
        }
        cx.notify();
    }
}
