//! Navigate cached Search hits, the projects a document is used in, and the
//! person’s favourite documents, as their live project or milestone
//! becomes available.
use std::collections::HashSet;

use gpui_kit::Context;
use subspace_api_client::{
    documents::{DocumentHomeKind, ProjectDocument},
    projects::PlanningProject,
    signed_in_generation,
};
use subspace_framework::dashboard::full_text::Hit;

use crate::{ProjectSection, Projects, navigation};

enum Location {
    Home(Home),
    References(HashSet<String>),
}

pub(super) struct Destination {
    location: Location,
    then: Then,
    account: Option<u64>,
}

/// Where something is kept. What an initiative keeps shows in its projects.
#[derive(Clone, PartialEq, Eq)]
pub(super) enum Home {
    Project(String),
    Initiative(String),
}

impl Home {
    pub(super) fn as_ref(&self) -> subspace_api_client::documents::DocumentHomeRef<'_> {
        use subspace_api_client::documents::DocumentHomeRef;
        match self {
            Self::Project(id) => DocumentHomeRef::Project(id),
            Self::Initiative(id) => DocumentHomeRef::Initiative(id),
        }
    }
}

/// What opens in the project.
enum Then {
    Overview,
    Milestone(String),
    Document(Box<ProjectDocument>, Option<String>),
}

// qual:allow(coupling, oi) reason: "Search navigation follows the Space’s account, project and milestone selection."
impl Projects {
    pub(super) fn open_search_hit(&mut self, hit: &Hit, cx: &mut Context<Self>) {
        self.follow_account(cx);
        if self.editing_held() {
            return;
        }
        let (project, then) = match hit.document.kind.as_str() {
            "project" => (hit.document.navigation.clone(), Then::Overview),
            "milestone" => {
                let Some(project) = hit.document.parent_id.clone() else {
                    return;
                };
                (project, Then::Milestone(hit.document.navigation.clone()))
            }
            _ => return,
        };
        self.open_destination(Location::Home(Home::Project(project)), then, cx);
    }

    /// Opens a project the document is used in, in whichever initiative.
    pub(super) fn open_project(&mut self, project: String, cx: &mut Context<Self>) {
        if !self.editing_held() {
            self.open_destination(Location::Home(Home::Project(project)), Then::Overview, cx);
        }
    }

    /// A favourite belongs to its home even when another initiative is open.
    pub(crate) fn open_favourite(&mut self, document: ProjectDocument, cx: &mut Context<Self>) {
        self.open_at_home(document, HashSet::new(), None, cx);
    }

    pub(super) fn open_at_home(
        &mut self,
        document: ProjectDocument,
        references: HashSet<String>,
        comment: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if self.editing_held() {
            return;
        }
        let home = document.home.as_ref().and_then(|home| match home.kind {
            DocumentHomeKind::Project => Some(Home::Project(home.id.clone())),
            DocumentHomeKind::Initiative => Some(Home::Initiative(home.id.clone())),
            _ => None,
        });
        let location = match home {
            Some(home) => Location::Home(home),
            None if !references.is_empty() => Location::References(references),
            None => return self.open_project_document(document, cx),
        };
        self.open_destination(location, Then::Document(Box::new(document), comment), cx);
    }

    fn open_destination(&mut self, location: Location, then: Then, cx: &mut Context<Self>) {
        self.document_link = None;
        self.search_destination = Some(Destination {
            location,
            then,
            account: self.account,
        });
        self.navigate_search_project(cx);
        if self.directory_task.is_none() && self.search_destination.is_some() {
            self.refresh(cx);
        }
    }

    /// Wait for the directory before choosing a reference. A project outside
    /// the current scope needs an initiative the picker can select.
    fn project_of(&self, location: &Location) -> Option<&PlanningProject> {
        match location {
            Location::Home(home) => self.project_for_home(home),
            Location::References(ids) => self
                .directory_projects()
                .filter(|project| ids.contains(&project.id))
                .filter(|project| self.in_scope(project) || project.initiative_id.is_some())
                .min_by_key(|project| {
                    (
                        !self.in_scope(project),
                        project.archived,
                        self.selected.as_ref() != Some(&project.id),
                    )
                }),
        }
    }

    fn project_for_home(&self, home: &Home) -> Option<&PlanningProject> {
        let keeps = |project: &&PlanningProject| match home {
            Home::Project(id) => project.id == *id,
            Home::Initiative(id) => project.initiative_id.as_ref() == Some(id),
        };
        let open = |project: &&PlanningProject| Some(&project.id) == self.selected.as_ref();
        let mut kept = self.directory_projects().filter(keeps);
        let Some(first) = kept.next() else {
            // An initiative page may also be linked from a project outside it.
            return match home {
                Home::Initiative(_) => self
                    .visible_projects()
                    .find(open)
                    .or_else(|| self.visible_projects().next()),
                Home::Project(_) => None,
            };
        };
        Some(
            std::iter::once(first)
                .chain(kept)
                .find(open)
                .unwrap_or(first),
        )
    }

    pub(super) fn navigate_search_project(&mut self, cx: &mut Context<Self>) {
        let Some(destination) = self.search_destination.take() else {
            return;
        };
        if destination.account != signed_in_generation() {
            return;
        }
        let found = self.project_of(&destination.location).map(|project| {
            let initiative = project.initiative_id.clone();
            (project.id.clone(), self.in_scope(project), initiative)
        });
        match found {
            Some((project, true, _)) => self.arrive(&project, destination, cx),
            Some((_, false, Some(initiative))) => {
                self.search_destination = Some(destination);
                self.initiatives
                    .update(cx, |catalog, cx| catalog.pick(&initiative, cx));
            }
            _ => self.search_destination = Some(destination),
        }
    }

    fn arrive(&mut self, project: &str, destination: Destination, cx: &mut Context<Self>) {
        self.select(project, cx);
        match &destination.then {
            Then::Overview => {
                self.show_page(navigation::Destination::Page(ProjectSection::Overview), cx);
            }
            Then::Milestone(milestone) if self.milestone(milestone).is_some() => {
                self.open_milestone(milestone, cx);
            }
            Then::Milestone(_) if self.record_task.is_some() => {
                self.search_destination = Some(destination);
            }
            Then::Milestone(_) => {}
            Then::Document(linked, comment) => {
                self.open_linked_document(*linked.clone(), comment.clone(), cx);
            }
        }
    }

    pub(super) fn cancel_document_link(&mut self) {
        self.document_link = None;
        self.search_destination
            .take_if(|target| matches!(target.then, Then::Document(..)));
    }

    /// Says so when the projects that were just read have no place for the
    /// document of a link.
    pub(super) fn miss_linked_document(&mut self, cx: &mut Context<Self>) {
        let missing = self.search_destination.as_ref().is_some_and(|destination| {
            matches!(destination.then, Then::Document(..))
                && self.project_of(&destination.location).is_none()
        });
        if missing {
            self.search_destination = None;
            let message = subspace_framework::dashboard::Toast::info(
                "Couldn’t find a project for this document.",
            );
            cx.emit(subspace_framework::dashboard::DashboardEvent::Toast(
                message,
            ));
        }
    }
}
