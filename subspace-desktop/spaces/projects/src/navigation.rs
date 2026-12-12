use gpui_kit::Context;

use crate::{Projects, Tab, evidence::EvidenceReturn};

pub(crate) enum Destination {
    Page(Tab),
    EvidenceReturn(EvidenceReturn),
}

impl Destination {
    fn tab(&self) -> Tab {
        match self {
            Self::Page(tab) => *tab,
            Self::EvidenceReturn(_) => Tab::Evidence,
        }
    }
}

// qual:allow(coupling, oi) reason: "A page transition closes the current reader and starts the read owned by its destination."
impl Projects {
    pub(crate) fn show_page(&mut self, destination: Destination, cx: &mut Context<Self>) {
        let tab = destination.tab();
        if self.editing_held() {
            return;
        }
        if let Destination::Page(tab) = destination {
            if tab == self.tab && self.milestone_pages.detail.is_none() {
                return;
            }
            if tab == Tab::Evidence && !self.evidence.visible() {
                return;
            }
        }
        self.milestone_pages.detail = None;
        self.milestone_pages.preview = None;
        if tab != self.tab || tab == Tab::Evidence {
            self.documents.close_page();
        }
        self.tab = tab;
        self.evidence.set_return(match destination {
            Destination::Page(_) => None,
            Destination::EvidenceReturn(place) => Some(place),
        });
        match tab {
            Tab::Documents => self.show_documents(cx),
            Tab::Evidence => self.refresh_evidence(cx),
            Tab::Overview | Tab::Milestones => self.read_recent_documents(cx),
        }
        cx.notify();
    }
}
