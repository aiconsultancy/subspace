use std::collections::BTreeMap;

use uuid::Uuid;

use super::{IssueEvidenceScreenshot, UploadFailure, UploadRequest};
use crate::issue_evidence::{CachedEvidence, Entry, writes::IssueEvidenceScope};

#[derive(Default)]
pub(in crate::issue_evidence) struct IssueEvidenceUploads {
    pub(super) next_id: u64,
    groups: BTreeMap<String, IssueUploads>,
}

#[derive(Default)]
struct IssueUploads {
    identifier: String,
    waiting: Vec<Upload>,
    running: Option<RunningUpload>,
}

pub(super) struct Upload {
    pub(super) entry: String,
    pub(super) screenshot: IssueEvidenceScreenshot,
    pub(super) state: UploadState,
    pub(super) key: Uuid,
}

#[derive(Clone, PartialEq, Eq)]
pub(super) enum UploadState {
    Queued,
    Sending,
    Failed(UploadFailure),
    Paused,
    ReadOnly,
}

impl UploadState {
    pub(super) fn stopped(&self) -> bool {
        matches!(self, Self::Failed(_) | Self::Paused | Self::ReadOnly)
    }

    pub(super) fn retryable(&self) -> bool {
        self.stopped() && !matches!(self, Self::Failed(UploadFailure::Removed))
    }

    pub(super) fn follow_availability(&mut self, availability: Availability) -> bool {
        *self = match (availability, &*self) {
            (Availability::Editable, Self::ReadOnly) => Self::Paused,
            (
                Availability::ReadOnly,
                Self::ReadOnly | Self::Failed(UploadFailure::Problem(_) | UploadFailure::Removed),
            ) => return false,
            (Availability::ReadOnly, _) => Self::ReadOnly,
            _ => return false,
        };
        true
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Availability {
    Editable,
    ReadOnly,
    Missing,
    Retired,
}

impl Availability {
    pub(super) fn for_entry(entry: Option<&Entry>) -> Self {
        match entry {
            Some(row) if row.data.can_edit => Self::Editable,
            Some(_) => Self::ReadOnly,
            None => Self::Missing,
        }
    }

    pub(super) fn visible(self) -> bool {
        matches!(self, Self::Editable | Self::ReadOnly)
    }
}

pub(super) struct RunningUpload {
    pub(super) job: Upload,
    availability: Availability,
}

impl RunningUpload {
    pub(super) fn visible(&self) -> bool {
        self.availability.visible()
    }
}

impl IssueUploads {
    fn clear(&mut self) {
        self.waiting.clear();
        if let Some(slot) = &mut self.running {
            slot.availability = Availability::Retired;
        }
    }

    fn empty(&self) -> bool {
        self.waiting.is_empty() && self.running.is_none()
    }
}

impl IssueEvidenceUploads {
    pub(super) fn enqueue(
        &mut self,
        scope: &IssueEvidenceScope,
        entry: &str,
        screenshots: Vec<IssueEvidenceScreenshot>,
        state: UploadState,
    ) {
        let group = self.groups.entry(scope.issue.clone()).or_default();
        group.identifier.clone_from(&scope.identifier);
        group
            .waiting
            .extend(screenshots.into_iter().map(|screenshot| Upload {
                entry: entry.into(),
                screenshot,
                state: state.clone(),
                key: Uuid::new_v4(),
            }));
    }

    pub(super) fn waiting(&self, issue: &str) -> &[Upload] {
        self.groups.get(issue).map_or(&[], |group| &group.waiting)
    }

    pub(super) fn is_running(&self, issue: &str) -> bool {
        self.groups
            .get(issue)
            .is_some_and(|group| group.running.is_some())
    }

    pub(super) fn start(&mut self, issue: &str, index: usize) -> Option<(String, UploadRequest)> {
        let group = self.groups.get_mut(issue)?;
        let mut job = group.waiting.remove(index);
        job.state = UploadState::Sending;
        let entry = job.entry.clone();
        let request = UploadRequest::begin(&job);
        group.running = Some(RunningUpload {
            job,
            availability: Availability::Editable,
        });
        Some((entry, request))
    }

    pub(super) fn take_running(&mut self, issue: &str) -> Option<RunningUpload> {
        self.groups.get_mut(issue)?.running.take()
    }

    pub(super) fn settle(
        &mut self,
        issue: &str,
        mut running: RunningUpload,
        stopped: Option<UploadState>,
    ) {
        if let Some(group) = self.groups.get_mut(issue)
            && let Some(mut state) = stopped
            && running.visible()
        {
            state.follow_availability(running.availability);
            running.job.state = state;
            group.waiting.push(running.job);
        }
        self.remove_empty(issue);
    }

    fn remove_empty(&mut self, issue: &str) {
        if self.groups.get(issue).is_some_and(IssueUploads::empty) {
            self.groups.remove(issue);
        }
    }

    pub(super) fn visible(&self, issue: &str) -> impl Iterator<Item = &Upload> {
        self.groups.get(issue).into_iter().flat_map(|group| {
            group
                .running
                .as_ref()
                .filter(|slot| slot.visible())
                .map(|slot| &slot.job)
                .into_iter()
                .chain(&group.waiting)
        })
    }

    pub(in crate::issue_evidence) fn count(&self, issue: &str, entry: &str) -> usize {
        self.visible(issue).filter(|row| row.entry == entry).count()
    }

    pub(in crate::issue_evidence) fn sending(&self, issue: &str, entry: &str) -> bool {
        self.groups
            .get(issue)
            .and_then(|group| group.running.as_ref())
            .is_some_and(|slot| slot.visible() && slot.job.entry == entry)
    }

    pub(in crate::issue_evidence) fn reserved_bytes(&self) -> usize {
        self.groups
            .values()
            .flat_map(|group| {
                group
                    .running
                    .as_ref()
                    .map(|slot| &slot.job)
                    .into_iter()
                    .chain(&group.waiting)
            })
            .map(|job| job.screenshot.file.bytes.len())
            .sum()
    }

    pub(in crate::issue_evidence) fn drop_entry(&mut self, issue: &str, entry: &str) {
        if let Some(group) = self.groups.get_mut(issue) {
            group.waiting.retain(|row| row.entry != entry);
            if let Some(slot) = group
                .running
                .as_mut()
                .filter(|slot| slot.job.entry == entry)
            {
                slot.availability = Availability::Retired;
            }
        }
        self.remove_empty(issue);
    }

    pub(in crate::issue_evidence) fn drop_issue(&mut self, reference: &str) -> bool {
        let mut changed = false;
        self.groups.retain(|issue, group| {
            if issue.eq_ignore_ascii_case(reference)
                || group.identifier.eq_ignore_ascii_case(reference)
            {
                changed |= !group.waiting.is_empty()
                    || group.running.as_ref().is_some_and(RunningUpload::visible);
                group.clear();
            }
            !group.empty()
        });
        changed
    }

    pub(in crate::issue_evidence) fn clear(&mut self) {
        self.groups.retain(|_, group| {
            group.clear();
            !group.empty()
        });
    }

    pub(in crate::issue_evidence) fn pause_queued(&mut self) {
        for row in self
            .groups
            .values_mut()
            .flat_map(|group| &mut group.waiting)
        {
            if row.state == UploadState::Queued {
                row.state = UploadState::Paused;
            }
        }
    }

    pub(in crate::issue_evidence) fn follow_entries(&mut self, cached: &CachedEvidence) -> bool {
        let Some(group) = self.groups.get_mut(&cached.issue) else {
            return false;
        };
        group.identifier.clone_from(&cached.identifier);
        let availability =
            |id: &str| Availability::for_entry(cached.entries.iter().find(|row| row.data.id == id));
        let mut changed = false;
        if let Some(slot) = group
            .running
            .as_mut()
            .filter(|slot| slot.availability != Availability::Retired)
        {
            let next = availability(&slot.job.entry);
            changed = next != slot.availability;
            slot.availability = next;
        }
        let before = group.waiting.len();
        group.waiting.retain_mut(|row| {
            let next = availability(&row.entry);
            changed |= row.state.follow_availability(next);
            next.visible()
        });
        changed |= group.waiting.len() != before;
        self.remove_empty(&cached.issue);
        changed
    }

    pub(super) fn dismiss(&mut self, issue: &str, id: u64) -> bool {
        let Some(group) = self.groups.get_mut(issue) else {
            return false;
        };
        let before = group.waiting.len();
        group
            .waiting
            .retain(|row| row.screenshot.id != id || !row.state.stopped());
        let changed = group.waiting.len() != before;
        self.remove_empty(issue);
        changed
    }

    pub(super) fn requeue(&mut self, issue: &str, index: usize) {
        if let Some(group) = self.groups.get_mut(issue) {
            group.waiting[index].state = UploadState::Queued;
        }
    }

    pub(super) fn pending(&self, issue: &str, entry: &str) -> bool {
        self.visible(issue).any(|row| {
            row.entry == entry && matches!(row.state, UploadState::Queued | UploadState::Sending)
        })
    }

    #[cfg(test)]
    pub(in crate::issue_evidence) fn stopped_message(
        &self,
        issue: &str,
        entry: &str,
    ) -> Option<String> {
        self.waiting(issue)
            .iter()
            .find(|row| row.entry == entry && row.state.stopped())
            .map(|row| super::view::upload_label(&row.state))
    }

    pub(in crate::issue_evidence) fn stopped(
        &self,
        issue: &str,
    ) -> impl Iterator<Item = (&str, u64, &str, bool)> {
        self.waiting(issue)
            .iter()
            .filter(|row| row.state.stopped())
            .map(|row| {
                (
                    row.entry.as_str(),
                    row.screenshot.id,
                    row.screenshot.file.declaration.file_name(),
                    row.state.retryable(),
                )
            })
    }
}
