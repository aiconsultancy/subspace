//! What the document that shows allows its comments: whether the person may
//! write, whether passages are marked, and whom they can mention.

use gpui_kit::App;
use subspace_api_client::documents::{CoreDocument, DocumentHomeKind};

use crate::{Projects, documents::OpenDocument};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ReadOnly {
    Archived(&'static str),
    Viewer,
}

impl ReadOnly {
    pub(super) fn explanation(self) -> &'static str {
        match self {
            Self::Archived(reason) => reason,
            Self::Viewer => "Viewers can read comments but not add them.",
        }
    }
}

#[derive(Clone, Default, PartialEq, Eq)]
pub(super) struct Reading {
    /// Why the person can only read the comments.
    pub(super) read_only: Option<ReadOnly>,
    /// Whether the text on show is the latest revision, which has the marks.
    pub(super) latest: bool,
    /// Whether the threads come after the text, in the page, for want of the
    /// inspector.
    pub(super) in_page: bool,
    /// The document's own home sets the scope for mention suggestions.
    pub(super) home: Option<crate::search::Home>,
}

// qual:allow(coupling, oi) reason: "The Space combines the active tab, project permissions and initiative membership for the discussion."
impl Projects {
    pub(super) fn reading(&self, document: &OpenDocument, in_page: bool, cx: &App) -> Reading {
        let record = document.record();
        Reading {
            read_only: record.and_then(|record| self.comments_read_only(record, document, cx)),
            latest: document.shows_latest(),
            in_page,
            home: record
                .and_then(|record| record.home.as_ref())
                .and_then(|home| match home.kind {
                    DocumentHomeKind::Project => {
                        Some(crate::search::Home::Project(home.id.clone()))
                    }
                    DocumentHomeKind::Initiative => {
                        Some(crate::search::Home::Initiative(home.id.clone()))
                    }
                    _ => None,
                }),
        }
    }

    /// Nothing for a home of which the app does not know what the person may
    /// do. There the service decides.
    fn comments_read_only(
        &self,
        document: &CoreDocument,
        tab: &OpenDocument,
        cx: &App,
    ) -> Option<ReadOnly> {
        if document.archived_at.is_some() {
            return Some(ReadOnly::Archived(
                "Comments are read-only while the document is archived.",
            ));
        }
        if let Some(home) = document
            .home
            .as_ref()
            .filter(|home| home.kind == DocumentHomeKind::Initiative)
        {
            let archived =
                ReadOnly::Archived("Comments are read-only while the initiative is archived.");
            if let Some(access) = &home.initiative_access {
                if access.archived {
                    return Some(archived);
                }
                return (!access.can_edit_work).then_some(ReadOnly::Viewer);
            }
            let catalog = self.initiatives.read(cx);
            let member = catalog.memberships().iter().find(|item| item.id == home.id);
            let pane = tab.comments.as_ref()?.pane.read(cx);
            let me = pane.discussion.read(cx).me.as_ref()?;
            if member.is_none() && me.scoped_access().is_some() && catalog.memberships_known() {
                return Some(archived);
            }
            let access = member?.access.as_ref()?;
            return (!access.can_edit_work).then_some(ReadOnly::Viewer);
        }
        let project = self.home_project(document)?;
        if project.archived {
            return Some(ReadOnly::Archived(
                "Comments are read-only while the project is archived.",
            ));
        }
        (!project.can_edit_work()).then_some(ReadOnly::Viewer)
    }
}
