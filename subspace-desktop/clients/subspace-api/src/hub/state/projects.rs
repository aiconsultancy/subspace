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

/// Their states stay until a read of the list finds the project's default
/// missing from them.
fn retain_workflow_states(fresh: &mut [Project], cached: &mut [Project]) {
    for project in fresh {
        if let Some(previous) = cached.iter_mut().find(|held| held.id == project.id) {
            project.states = std::mem::take(&mut previous.states);
        }
    }
}
