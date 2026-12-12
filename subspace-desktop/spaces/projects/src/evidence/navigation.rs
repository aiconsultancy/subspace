use gpui_kit::{Context, point, px};
use subspace_framework::dashboard::ReturnLocation;

use super::{Availability, Filters};
use crate::{Projects, Tab};

// qual:allow(coupling, oi) reason: "Return navigation restores the selected project, filters and scroll only for the originating account and access revision."
impl Projects {
    pub(crate) fn evidence_place(&self) -> Option<ReturnLocation> {
        self.evidence_summary()?;
        let project = &self.visible_record()?.project;
        let account = self
            .account
            .map_or_else(|| "-".into(), |value| value.to_string());
        let revision = self.access_revision;
        let filters = self.evidence.filters;
        let offset = f32::from(self.milestone_pages.evidence_scroll.offset().y);
        Some(ReturnLocation {
            label: format!("Project evidence · {}", project.name).into(),
            key: format!(
                "evidence:{account}:{revision}:{}:{}:{}:{offset}",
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
        self.show_evidence_place(place, cx);
        true
    }

    fn can_return_to_evidence(&self, place: &Place<'_>) -> bool {
        place.matches(self.account, self.access_revision)
            && !self.editing_held()
            && self.visible_projects().any(|row| row.id == place.project)
            && (self.selected.as_deref() != Some(place.project)
                || self.evidence.availability != Availability::Unsupported)
    }

    fn show_evidence_place(&mut self, place: Place<'_>, cx: &mut Context<Self>) {
        self.milestone_pages.detail = None;
        self.milestone_pages.preview = None;
        self.tab = Tab::Evidence;
        self.filter_evidence(place.filters, cx);
        self.evidence.restore_scroll = Some(place.offset);
        self.refresh_evidence(cx);
        cx.notify();
    }

    pub(crate) fn restore_evidence_scroll(&mut self) {
        if self.evidence_summary().is_some()
            && let Some(offset) = self.evidence.restore_scroll.take()
        {
            self.milestone_pages
                .evidence_scroll
                .set_offset(point(Default::default(), px(offset)));
        }
    }
}

struct Place<'a> {
    account: Option<u64>,
    revision: u64,
    project: &'a str,
    filters: Filters,
    offset: f32,
}

impl<'a> Place<'a> {
    fn matches(&self, account: Option<u64>, revision: u64) -> bool {
        (self.account, self.revision) == (account, revision)
    }

    fn parse(key: &'a str) -> Option<Self> {
        let [account, revision, project, group, state, offset] = key
            .strip_prefix("evidence:")?
            .split(':')
            .collect::<Vec<_>>()
            .try_into()
            .ok()?;
        let offset: f32 = offset.parse().ok()?;
        offset.is_finite().then_some(Self {
            account: if account == "-" {
                None
            } else {
                Some(account.parse().ok()?)
            },
            revision: revision.parse().ok()?,
            project,
            filters: Filters::parse(group, state)?,
            offset,
        })
    }
}
