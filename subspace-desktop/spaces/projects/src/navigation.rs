//! The open project's sections, what the pane shows of it, and moves between
//! them.

use gpui_kit::{Context, Window};
use subspace_framework::dashboard::ReturnLocation;
use subspace_framework::lucide::{IconName, SvgIcon};

use crate::{Projects, documents::OpenDocument, evidence::EvidenceReturn, milestone_page::Detail};

/// A view of the open project.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum ProjectSection {
    #[default]
    Overview,
    Milestones,
    Documents,
    Evidence,
}

impl ProjectSection {
    pub(crate) const ALL: [Self; 4] = [
        Self::Overview,
        Self::Milestones,
        Self::Documents,
        Self::Evidence,
    ];

    // qual:allow(dry, repeated_matches) reason: "A section label is independent of its stable link key. Neither match describes the PrState variants grouped here."
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Overview => "Overview",
            Self::Milestones => "Milestones",
            Self::Documents => "Documents",
            Self::Evidence => "Project evidence",
        }
    }

    // qual:allow(dry, boilerplate) reason: "The one place a section's glyph is chosen."
    pub(crate) fn icon(self) -> SvgIcon {
        match self {
            Self::Overview => IconName::PanelTop,
            Self::Milestones => IconName::Flag,
            Self::Documents => IconName::FileText,
            Self::Evidence => IconName::SquareCheck,
        }
    }

    /// Its name in return links, navigator rows and the view menu.
    pub(crate) fn key(self) -> &'static str {
        match self {
            Self::Overview => "overview",
            Self::Milestones => "milestones",
            Self::Documents => "documents",
            Self::Evidence => "evidence",
        }
    }

    pub(crate) fn from_key(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|section| section.key() == key)
    }
}

/// What the pane shows of the open project: a section, or a document or a
/// milestone opened over it.
pub(crate) enum Shown<'a> {
    Section(ProjectSection),
    Document(&'a OpenDocument),
    Milestone(&'a Detail),
}

pub(crate) enum Destination {
    Page(ProjectSection),
    EvidenceReturn(EvidenceReturn),
}

// qual:allow(coupling, oi) reason: "A move between sections closes what is open over the section left and starts the read its destination owns."
impl Projects {
    pub(crate) fn shown(&self) -> Shown<'_> {
        if let Some(detail) = &self.milestone_pages.detail {
            Shown::Milestone(detail)
        } else if let Some(document) = self.documents.open.active() {
            Shown::Document(document)
        } else {
            Shown::Section(self.section)
        }
    }

    /// The section that what the pane shows belongs to.
    pub(crate) fn shown_section(&self) -> ProjectSection {
        match self.shown() {
            Shown::Section(section) => section,
            Shown::Document(_) => ProjectSection::Documents,
            Shown::Milestone(_) => ProjectSection::Milestones,
        }
    }

    /// The sections the open project has: project evidence once the service
    /// has shown that it keeps it, or while it is what shows.
    pub(crate) fn sections(&self) -> impl Iterator<Item = ProjectSection> {
        ProjectSection::ALL
            .into_iter()
            .filter(|section| *section == self.section || self.has_section(*section))
    }

    fn has_section(&self, section: ProjectSection) -> bool {
        section != ProjectSection::Evidence || self.evidence.visible()
    }

    pub(crate) fn show_page(&mut self, destination: Destination, cx: &mut Context<Self>) {
        if self.editing_held() {
            return;
        }
        let (section, place) = match destination {
            Destination::Page(section) if self.has_section(section) => (section, None),
            Destination::Page(_) => (ProjectSection::Overview, None),
            Destination::EvidenceReturn(place) => (ProjectSection::Evidence, Some(place)),
        };
        self.cancel_document_link();
        self.documents.open.leave();
        self.milestone_pages.detail = None;
        cx.notify();
        if place.is_none() && section == self.section {
            return;
        }
        self.milestone_pages.preview = None;
        if section != self.section {
            self.documents.close_page();
        }
        self.section = section;
        self.evidence.set_return(place);
        self.read_section(cx);
    }

    /// Reads what the open section lists.
    pub(crate) fn read_section(&mut self, cx: &mut Context<Self>) {
        match self.section {
            ProjectSection::Documents => self.show_documents(cx),
            ProjectSection::Evidence => self.refresh_evidence(cx),
            ProjectSection::Overview | ProjectSection::Milestones => self.read_recent_documents(cx),
        }
    }

    /// Back's name, while something is open over the section.
    pub(crate) fn back_label(&self) -> Option<String> {
        if self.documents.stays_open() {
            return None;
        }
        let under = match self.shown() {
            Shown::Section(_) => return None,
            Shown::Milestone(_) if self.documents.open.active().is_some() => "document",
            Shown::Milestone(_) | Shown::Document(_) => self.section.label(),
        };
        Some(format!("Back to {}", under.to_lowercase()))
    }

    /// Back: from a milestone to what it was opened over, or from a document,
    /// which keeps its tab, to the section.
    pub(crate) fn go_back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.documents.stays_open() {
            return;
        }
        self.cancel_document_link();
        if self.milestone_pages.detail.take().is_some() {
            self.read_open_document(cx);
        } else {
            self.documents.open.leave();
        }
        self.focus.focus(window, cx);
        cx.notify();
    }

    /// Where the pane is, for a Back in another Space, or in Issues from
    /// `issue`, which was opened here.
    pub(crate) fn place(&self, issue: Option<&str>) -> Option<ReturnLocation> {
        match self.shown() {
            Shown::Milestone(detail) => self.milestone_place(detail),
            Shown::Document(document) => self.document_place(document),
            Shown::Section(ProjectSection::Evidence) => self.evidence_place(issue),
            Shown::Section(ProjectSection::Documents) => self.catalogue_place(),
            Shown::Section(ProjectSection::Overview | ProjectSection::Milestones) => None,
        }
    }
}
