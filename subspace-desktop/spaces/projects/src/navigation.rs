//! The open project's sections, and moves between them.

use gpui_kit::Context;

use crate::{Projects, evidence::EvidenceReturn};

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

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Overview => "Overview",
            Self::Milestones => "Milestones",
            Self::Documents => "Documents",
            Self::Evidence => "Project evidence",
        }
    }

    /// Its name in return links.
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

pub(crate) enum Destination {
    Page(ProjectSection),
    EvidenceReturn(EvidenceReturn),
}

// qual:allow(coupling, oi) reason: "A page transition closes the current reader and starts the read owned by its destination."
impl Projects {
    pub(crate) fn close_milestone(&mut self, cx: &mut Context<Self>) {
        if self.milestone_pages.detail.take().is_some() {
            cx.notify();
        }
    }

    pub(crate) fn available_page(&self, section: ProjectSection) -> ProjectSection {
        if section == ProjectSection::Evidence && !self.evidence.visible() {
            ProjectSection::Overview
        } else {
            section
        }
    }

    pub(crate) fn show_page(&mut self, destination: Destination, cx: &mut Context<Self>) {
        if self.editing_held() {
            return;
        }
        let (section, place) = match destination {
            Destination::Page(section) => (self.available_page(section), None),
            Destination::EvidenceReturn(place) => (ProjectSection::Evidence, Some(place)),
        };
        if place.is_none() && section == self.section {
            self.close_milestone(cx);
            return;
        }
        self.milestone_pages.detail = None;
        self.milestone_pages.preview = None;
        if section != self.section {
            self.documents.close_page();
        }
        self.section = section;
        self.evidence.set_return(place);
        match section {
            ProjectSection::Documents => self.show_documents(cx),
            ProjectSection::Evidence => self.refresh_evidence(cx),
            ProjectSection::Overview | ProjectSection::Milestones => self.read_recent_documents(cx),
        }
        cx.notify();
    }
}
