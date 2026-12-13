use gpui_kit::Context;

use crate::{Projects, Tab, evidence::EvidenceReturn};

pub(crate) enum Destination {
    Page(Tab),
    EvidenceReturn(EvidenceReturn),
}

// qual:allow(coupling, oi) reason: "A page transition closes the current reader and starts the read owned by its destination."
impl Projects {
    pub(crate) fn close_milestone(&mut self, cx: &mut Context<Self>) {
        if self.milestone_pages.detail.take().is_some() {
            cx.notify();
        }
    }

    pub(crate) fn available_page(&self, tab: Tab) -> Tab {
        if tab == Tab::Evidence && !self.evidence.visible() {
            Tab::Overview
        } else {
            tab
        }
    }

    pub(crate) fn show_page(&mut self, destination: Destination, cx: &mut Context<Self>) {
        if self.editing_held() {
            return;
        }
        let (tab, place) = match destination {
            Destination::Page(tab) => (self.available_page(tab), None),
            Destination::EvidenceReturn(place) => (Tab::Evidence, Some(place)),
        };
        if place.is_none() && tab == self.tab {
            self.close_milestone(cx);
            return;
        }
        self.milestone_pages.detail = None;
        self.milestone_pages.preview = None;
        if tab != self.tab {
            self.documents.close_page();
        }
        self.tab = tab;
        self.evidence.set_return(place);
        match tab {
            Tab::Documents => self.show_documents(cx),
            Tab::Evidence => self.refresh_evidence(cx),
            Tab::Overview | Tab::Milestones => self.read_recent_documents(cx),
        }
        cx.notify();
    }
}
