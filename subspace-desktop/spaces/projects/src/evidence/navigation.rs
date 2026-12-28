use std::{cell::Cell, rc::Rc};

use gpui_kit::{
    Context, ParentElement, ScrollAnchor, ScrollHandle, StatefulInteractiveElement,
    base::ElementExt as _,
};
use subspace_framework::dashboard::ReturnLocation;

use super::{Availability, Evidence, Filters};
use crate::{ProjectSection, Projects, navigation::Destination};

pub(crate) struct EvidenceReturn {
    filters: Filters,
    row: Option<String>,
}

impl Evidence {
    pub(crate) fn set_return(&mut self, place: Option<EvidenceReturn>) {
        self.anchor = place.and_then(|place| {
            self.set_filters(place.filters);
            self.pending = None;
            self.scroll.set_offset(Default::default());
            Some(RowAnchor {
                issue: place.row?,
                pending: Rc::new(Cell::new(true)),
                can_restart: true,
            })
        });
    }

    pub(super) fn restoring_row(&self) -> bool {
        self.anchor
            .as_ref()
            .is_some_and(|anchor| anchor.pending.get())
    }

    pub(super) fn take_restart(&mut self) -> bool {
        self.anchor
            .as_mut()
            .filter(|anchor| anchor.pending.get())
            .is_none_or(|anchor| std::mem::take(&mut anchor.can_restart))
    }

    pub(super) fn committed_row_anchor(&self) -> Option<&RowAnchor> {
        if self.pending.is_some() || self.error.is_some() {
            return None;
        }
        self.anchor.as_ref()
    }
}

// qual:allow(coupling, oi) reason: "Return navigation validates the original account, access and project before restoring the row."
impl Projects {
    pub(crate) fn evidence_place(&self, issue: Option<&str>) -> Option<ReturnLocation> {
        self.evidence_summary()?;
        let project = &self.visible_record()?.project;
        let account = self
            .account
            .map_or_else(|| "-".into(), |value| value.to_string());
        let revision = self.access_revision;
        let filters = self.evidence.filters;
        let row = self
            .evidence
            .report()?
            .items
            .iter()
            .find(|row| Some(row.identifier.as_str()) == issue);
        let anchor = row.map_or("", |row| row.id.as_str());
        Some(ReturnLocation {
            label: format!("Project evidence · {}", project.name).into(),
            key: format!(
                "evidence:{account}:{revision}:{}:{}:{}:{anchor}",
                project.id,
                filters.group_by.as_str(),
                filters.state.as_str(),
            )
            .into(),
        })
    }

    pub(crate) fn return_to_evidence(&mut self, key: &str, cx: &mut Context<Self>) -> bool {
        self.follow_account(cx);
        let Some(place) = Place::parse(key).filter(|place| self.can_return_to_evidence(place))
        else {
            return false;
        };
        self.select(place.project, cx);
        self.show_page(Destination::EvidenceReturn(place.destination), cx);
        true
    }

    fn can_return_to_evidence(&self, place: &Place<'_>) -> bool {
        (place.account, place.revision) == (self.account, self.access_revision)
            && !self.editing_held()
            && self.visible_projects().any(|row| row.id == place.project)
            && (self.selected.as_deref() != Some(place.project)
                || self.evidence.availability != Availability::Unsupported)
    }

    pub(super) fn continue_to_evidence_anchor(&mut self, cx: &mut Context<Self>) {
        let evidence = &mut self.evidence;
        let Some(anchor) = evidence.committed_row_anchor() else {
            return;
        };
        let Some(report) = evidence.report() else {
            return;
        };
        if self.section != ProjectSection::Evidence
            || !anchor.pending.get()
            || report.items.iter().any(|row| row.id == anchor.issue)
        {
            return;
        }
        if let Some(read) = evidence.read_more() {
            self.read_evidence(read, cx);
        } else {
            evidence.anchor = None;
            evidence.scroll.set_offset(Default::default());
        }
    }
}

struct Place<'a> {
    account: Option<u64>,
    revision: u64,
    project: &'a str,
    destination: EvidenceReturn,
}

impl<'a> Place<'a> {
    fn parse(key: &'a str) -> Option<Self> {
        let [account, revision, project, group, state, row] = key
            .strip_prefix("evidence:")?
            .split(':')
            .collect::<Vec<_>>()
            .try_into()
            .ok()?;
        Some(Self {
            account: if account == "-" {
                None
            } else {
                Some(account.parse().ok()?)
            },
            revision: revision.parse().ok()?,
            project,
            destination: EvidenceReturn {
                filters: Filters::parse(group, state)?,
                row: (!row.is_empty()).then(|| row.to_owned()),
            },
        })
    }
}

/// The target survives paging and fires when its row has layout in the evidence viewport.
pub(super) struct RowAnchor {
    issue: String,
    pending: Rc<Cell<bool>>,
    can_restart: bool,
}

impl RowAnchor {
    pub(super) fn attach<E>(&self, id: &str, row: E, scroll: &ScrollHandle) -> E
    where
        E: ParentElement + StatefulInteractiveElement,
    {
        if id != self.issue || !self.pending.get() {
            return row;
        }
        let anchor = ScrollAnchor::for_handle(scroll.clone());
        let pending = self.pending.clone();
        row.anchor_scroll(Some(anchor.clone()))
            .on_prepaint(move |_, window, cx| {
                if pending.replace(false) {
                    anchor.scroll_to(window, cx);
                }
            })
    }
}
