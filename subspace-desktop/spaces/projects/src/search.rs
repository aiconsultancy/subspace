//! Navigate cached Search hits, and the projects a document is used in, as
//! their live project or milestone becomes available.
use gpui_kit::Context;
use subspace_api_client::signed_in_generation;
use subspace_framework::dashboard::full_text::Hit;

use crate::{ProjectSection, Projects, navigation};

pub(super) struct Destination {
    project: String,
    milestone: Option<String>,
    account: Option<u64>,
}

// qual:allow(coupling, oi) reason: "Search navigation follows the Space’s account, project and milestone selection."
impl Projects {
    pub(super) fn open_search_hit(&mut self, hit: &Hit, cx: &mut Context<Self>) {
        self.follow_account(cx);
        if self.editing_held() {
            return;
        }
        let (project, milestone) = match hit.document.kind.as_str() {
            "project" => (hit.document.navigation.clone(), None),
            "milestone" => {
                let Some(project) = hit.document.parent_id.clone() else {
                    return;
                };
                (project, Some(hit.document.navigation.clone()))
            }
            _ => return,
        };
        self.open_destination(project, milestone, cx);
    }

    /// Opens a project the document is used in, in whichever initiative.
    pub(super) fn open_project(&mut self, project: String, cx: &mut Context<Self>) {
        if !self.editing_held() {
            self.open_destination(project, None, cx);
        }
    }

    fn open_destination(
        &mut self,
        project: String,
        milestone: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.search_destination = Some(Destination {
            project,
            milestone,
            account: self.account,
        });
        self.navigate_search_project(cx);
        if self.directory_task.is_none() && self.search_destination.is_some() {
            self.refresh(cx);
        }
    }

    pub(super) fn navigate_search_project(&mut self, cx: &mut Context<Self>) {
        let Some(destination) = self.search_destination.take() else {
            return;
        };
        if destination.account != signed_in_generation() {
            return;
        }
        if self
            .visible_projects()
            .any(|project| project.id == destination.project)
        {
            self.select(&destination.project, cx);
            if let Some(milestone) = &destination.milestone {
                if self.milestone(milestone).is_some() {
                    self.open_milestone(milestone, cx);
                } else if self.record_task.is_some() {
                    self.search_destination = Some(destination);
                }
            } else {
                self.show_page(navigation::Destination::Page(ProjectSection::Overview), cx);
            }
            return;
        }
        let initiative = self
            .projects
            .as_ref()
            .and_then(|rows| rows.as_ref().ok())
            .and_then(|rows| {
                rows.iter()
                    .find(|project| project.id == destination.project)
            })
            .and_then(|project| project.initiative_id.clone());
        self.search_destination = Some(destination);
        if let Some(id) = initiative {
            self.initiatives
                .update(cx, |catalog, cx| catalog.pick(&id, cx));
        }
    }
}
