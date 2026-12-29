//! What the person may do with a document, which its home decides, and what
//! that home is called.

use gpui_kit::App;
use subspace_api_client::{
    documents::{CoreDocument, DocumentHome, DocumentHomeKind},
    projects::PlanningProject,
};

use super::OpenDocument;
use crate::{Projects, view::project_label};

// qual:allow(coupling, oi) reason: "What a person may do with a document follows from the projects the Space has read."
impl Projects {
    pub(crate) fn may_edit(&self, document: &OpenDocument) -> bool {
        document
            .record()
            .is_some_and(|record| self.may_edit_document(record))
    }

    pub(super) fn may_edit_document(&self, document: &CoreDocument) -> bool {
        document.archived_at.is_none()
            && self
                .home_project(document)
                .is_none_or(PlanningProject::can_edit_work)
    }

    /// Archiving and unarchiving are for those who manage the home.
    pub(super) fn may_archive_document(&self, document: &CoreDocument, cx: &App) -> bool {
        if let Some(home) = document
            .home
            .as_ref()
            .filter(|h| h.kind == DocumentHomeKind::Initiative)
        {
            if let Some(access) = &home.initiative_access {
                return access.can_manage_documents();
            }
            return self
                .initiatives
                .read(cx)
                .memberships()
                .iter()
                .find(|item| item.id == home.id)
                .and_then(|item| item.access.as_ref())
                .map_or_else(
                    || {
                        self.membership_admin
                            .as_ref()
                            .is_some_and(|me| me.is_admin && me.scoped_access().is_none())
                    },
                    |access| access.can_manage_documents(),
                );
        }
        self.home_project(document)
            .is_none_or(PlanningProject::can_manage_settings)
    }

    /// The project a document lives in. Nothing here knows what the person
    /// may do in another home, so there the service decides.
    pub(super) fn home_project(&self, document: &CoreDocument) -> Option<&PlanningProject> {
        self.known_home(document.home.as_ref()?)
    }

    pub(super) fn known_home(&self, home: &DocumentHome) -> Option<&PlanningProject> {
        if home.kind != DocumentHomeKind::Project {
            return None;
        }
        self.known_project(&home.id)
    }

    pub(super) fn known_project(&self, id: &str) -> Option<&PlanningProject> {
        let open = self.visible_record().map(|record| &record.project);
        open.into_iter()
            .chain(self.directory_projects())
            .find(|project| project.id == id)
    }

    /// A project's key and name if the app knows it, or the home's own name.
    pub(super) fn home_label(&self, document: &CoreDocument) -> Option<String> {
        let home = document.home.as_ref()?;
        Some(
            self.home_project(document)
                .map_or_else(|| home.name.clone(), project_label),
        )
    }
}
