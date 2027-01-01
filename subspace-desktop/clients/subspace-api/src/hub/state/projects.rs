//! The projects that the person can see, as the API last listed them.
use super::State;
use crate::model::Project;

impl State {
    /// Takes in the projects as the API lists them now.
    pub fn install_projects(&mut self, mut projects: Vec<Project>) {
        let held = &mut self.snapshot.projects;
        let keys = held.iter().map(|project| &project.key);
        if !keys.eq(projects.iter().map(|project| &project.key)) {
            self.reference_revision += 1;
        }
        retain_workflow_states(&mut projects, held);
        *held = projects;
        self.project_refresh.replaced();
    }
}

/// Their states are read once, while a project keeps its key and default.
fn retain_workflow_states(fresh: &mut [Project], cached: &mut [Project]) {
    for project in fresh {
        if let Some(previous) = cached.iter_mut().find(|previous| {
            previous.id == project.id
                && previous.key == project.key
                && previous.default_state_id == project.default_state_id
                && previous.archived_at == project.archived_at
        }) {
            project.states = std::mem::take(&mut previous.states);
        }
    }
}
