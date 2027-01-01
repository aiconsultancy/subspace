//! Evidence belongs to the selected issue. Its cached rows outlive a refresh
//! and recent issue visits, within one account and access scope.
mod dialog;
mod palette;
mod screenshots;
#[cfg(test)]
mod tests;
mod view;
mod writes;
pub(crate) use dialog::{bind_keys, render as dialog};
pub(crate) use view::section;

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};

use gpui_kit::{AppContext as _, Context, FocusHandle, SharedString, Task};
use subspace_api_client::{
    Backend, Error,
    hub::{HubSnapshot, HubStatus, IssueSnapshot, IssueStatus, ReadError, ScopeGeneration},
    issue_evidence::{IssueEvidence, IssueEvidenceRead, IssueEvidenceUpload},
    markdown::{Options, prepare_markdown},
    media::IssueImage,
};

use crate::Issues;

const RECENT_ISSUES: usize = 2;

#[derive(Clone, PartialEq, Eq)]
struct ReadKey {
    issue: String,
    identifier: String,
    revision: u64,
    updated_at: Option<Instant>,
}

#[derive(Default)]
pub(crate) struct Read {
    key: Option<ReadKey>,
    notice: EvidenceNotice,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum EvidenceNotice {
    #[default]
    None,
    Missing,
    Failed,
}

#[derive(Clone)]
struct EvidenceRequest {
    key: ReadKey,
    generation: ScopeGeneration,
    epoch: u64,
    write_sequence: u64,
    current: Arc<AtomicBool>,
}

impl EvidenceRequest {
    fn new(key: ReadKey, snapshot: &HubSnapshot, cache: &Cache) -> Self {
        Self {
            write_sequence: cache.write_sequence(&key.issue),
            key,
            generation: snapshot.generation(),
            epoch: snapshot.scope_epoch(),
            current: Arc::new(AtomicBool::new(true)),
        }
    }
}

struct PendingRead {
    request: EvidenceRequest,
    _task: Task<()>,
}

impl Drop for PendingRead {
    fn drop(&mut self) {
        self.request.current.store(false, Ordering::Release);
    }
}

/// The scoped cache and outstanding work, retained across issue visits.
pub(crate) struct EvidenceState {
    cache: Cache,
    pending: Option<PendingRead>,
    writes: writes::IssueEvidenceWrites,
    pub(crate) focus: FocusHandle,
}

impl EvidenceState {
    pub(crate) fn new<T>(cx: &mut Context<T>) -> Self {
        Self {
            cache: Cache::default(),
            pending: None,
            writes: writes::IssueEvidenceWrites::new(cx),
            focus: cx.focus_handle(),
        }
    }
}

#[derive(Default)]
struct Cache {
    rows: VecDeque<CachedEvidence>,
    generation: Option<ScopeGeneration>,
    endpoint: Endpoint,
}

struct CachedEvidence {
    issue: String,
    identifier: String,
    entries: Vec<Entry>,
    write_sequence: u64,
}

#[derive(Default, PartialEq, Eq)]
enum Endpoint {
    #[default]
    Unknown,
    Supported,
    Unsupported,
}

pub(crate) struct Entry {
    data: IssueEvidence,
    note: Option<SharedString>,
    images: Vec<IssueImage>,
    confirmed_absent_images: Vec<String>,
    edit_focus: FocusHandle,
    remove_focus: FocusHandle,
    image_actions: HashMap<String, FocusHandle>,
}

impl Entry {
    fn new(data: IssueEvidence, cx: &mut Context<Issues>) -> Self {
        let mut entry = Self {
            data,
            note: None,
            images: Vec::new(),
            confirmed_absent_images: Vec::new(),
            edit_focus: cx.focus_handle().tab_stop(true),
            remove_focus: cx.focus_handle().tab_stop(true),
            image_actions: HashMap::new(),
        };
        entry.update(cx);
        entry
    }

    fn update(&mut self, cx: &mut Context<Issues>) {
        self.images = self
            .data
            .screenshots()
            .map(|media| IssueImage {
                alt_text: media.file_name.clone(),
                media,
                comment_id: None,
            })
            .collect();
        self.note = self
            .data
            .note
            .as_deref()
            .map(|note| prepare_markdown(note, &Options::new(&[], &[])).into());
        self.image_actions
            .retain(|id, _| self.data.media.iter().any(|media| &media.id == id));
        for image in &self.data.media {
            self.image_actions
                .entry(image.id.clone())
                .or_insert_with(|| cx.focus_handle().tab_stop(true));
        }
    }

    fn replace(&mut self, mut data: IssueEvidence, write: bool, cx: &mut Context<Issues>) -> bool {
        let current = self.data.media_revision;
        let incoming = data.media_revision;
        if incoming < current || (write && incoming == current) {
            data.media.clone_from(&self.data.media);
            data.media_revision = current;
        } else if incoming > current {
            self.confirmed_absent_images.clear();
        } else {
            data.media
                .retain(|image| !self.confirmed_absent_images.contains(&image.id));
        }
        if write && data.version < self.data.version {
            data.title.clone_from(&self.data.title);
            data.note.clone_from(&self.data.note);
            data.pull_request_url
                .clone_from(&self.data.pull_request_url);
            data.commit_sha.clone_from(&self.data.commit_sha);
            data.updated_at.clone_from(&self.data.updated_at);
            data.updated_by.clone_from(&self.data.updated_by);
            data.version = self.data.version;
            data.can_edit = self.data.can_edit;
        }
        if self.data != data {
            self.data = data;
            self.update(cx);
            return true;
        }
        false
    }

    fn confirm_image_absent(&mut self, image: &str, cx: &mut Context<Issues>) -> bool {
        let len = self.data.media.len();
        self.data.media.retain(|row| row.id != image);
        if self.data.media.len() == len {
            return false;
        }
        // An image 404 confirms removal without supplying a new media revision.
        self.confirmed_absent_images.push(image.into());
        self.update(cx);
        true
    }
}

impl Cache {
    fn rows(&self, issue: &str) -> Option<&[Entry]> {
        self.rows
            .iter()
            .find(|row| row.issue == issue)
            .map(|row| row.entries.as_slice())
    }

    fn remove(&mut self, reference: &str) -> Option<CachedEvidence> {
        let index = self.rows.iter().position(|row| {
            row.issue.eq_ignore_ascii_case(reference)
                || row.identifier.eq_ignore_ascii_case(reference)
        })?;
        self.rows.remove(index)
    }

    fn store(&mut self, key: &ReadKey, data: Vec<IssueEvidence>, cx: &mut Context<Issues>) -> bool {
        let previous = self.remove(&key.issue);
        let write_sequence = previous.as_ref().map_or(0, |row| row.write_sequence);
        let mut changed = true;
        let entries = if let Some(previous) = previous {
            changed = !previous.entries.iter().map(|row| &row.data).eq(data.iter());
            if changed {
                let mut old: HashMap<_, _> = previous
                    .entries
                    .into_iter()
                    .map(|row| (row.data.id.clone(), row))
                    .collect();
                data.into_iter()
                    .map(|data| match old.remove(&data.id) {
                        Some(mut row) => {
                            row.replace(data, false, cx);
                            row
                        }
                        None => Entry::new(data, cx),
                    })
                    .collect()
            } else {
                previous.entries
            }
        } else {
            data.into_iter().map(|data| Entry::new(data, cx)).collect()
        };
        self.rows.push_front(CachedEvidence {
            issue: key.issue.clone(),
            identifier: key.identifier.clone(),
            entries,
            write_sequence,
        });
        self.rows.truncate(RECENT_ISSUES);
        changed
    }

    fn write_sequence(&self, issue: &str) -> u64 {
        self.rows
            .iter()
            .find(|row| row.issue == issue)
            .map_or(0, |row| row.write_sequence)
    }

    fn entries_for_write(&mut self, issue: &str) -> Option<&mut Vec<Entry>> {
        let row = self.rows.iter_mut().find(|row| row.issue == issue)?;
        row.write_sequence += 1;
        Some(&mut row.entries)
    }
}

// qual:allow(coupling, oi) reason: "The read follows the board's open issue, scoped hub and retained display."
impl Issues {
    /// `shown` says whether the snapshot's issue is this Space's to show.
    pub(crate) fn follow_issue_evidence(
        &mut self,
        snapshot: &HubSnapshot,
        shown: bool,
        cx: &mut Context<Self>,
    ) {
        let generation = Some(snapshot.generation());
        if self.issue_evidence.cache.generation != generation || access_lost(snapshot) {
            self.reset_issue_evidence(cx);
            self.issue_evidence.cache.generation = generation;
        }
        if let Some(issue) = snapshot.issue().filter(|_| shown)
            && *issue.status() == IssueStatus::Unavailable
        {
            // What was read is held under its ID, whatever it was opened by.
            let read = self.issue_view.issue_evidence.key.as_ref();
            let held = read.map_or(issue.identifier(), |key| &key.issue).to_owned();
            self.remove_issue_evidence(&held, cx);
        }
        let key = read_key(snapshot).filter(|_| shown);
        let read = &self.issue_view.issue_evidence;
        if read.key == key {
            return;
        }
        if read
            .key
            .as_ref()
            .is_some_and(|last| key.as_ref().is_none_or(|next| last.issue != next.issue))
        {
            self.retire_issue_evidence_visit(cx);
        } else {
            self.issue_evidence.pending = None;
        }
        self.issue_view.issue_evidence.key = key;
        self.read_issue_evidence(cx);
    }

    pub(crate) fn retire_issue_evidence_visit(&mut self, cx: &mut Context<Self>) {
        if let Some(dialog) = &self.issue_evidence.writes.dialog {
            dialog.restore_focus_after_navigation(self.focus.clone(), cx);
        }
        self.issue_evidence.pending = None;
        self.issue_evidence.writes.leave_issue();
        self.issue_view.issue_evidence = Read::default();
    }

    fn read_issue_evidence(&mut self, cx: &mut Context<Self>) {
        if self.issue_evidence.cache.endpoint == Endpoint::Unsupported || self.evidence_pending() {
            return;
        }
        let Some(key) = self.issue_view.issue_evidence.key.clone() else {
            return;
        };
        let Some(hub) = self
            .hub
            .clone()
            .filter(|hub| hub.service() == Backend::Subspace)
        else {
            return;
        };
        let snapshot = hub.snapshot();
        if !snapshot.issue().is_some_and(can_read_evidence)
            || read_key(&snapshot).as_ref() != Some(&key)
        {
            return;
        }
        let request = EvidenceRequest::new(key, &snapshot, &self.issue_evidence.cache);
        let issue = request.key.issue.clone();
        let active = request.current.clone();
        let pending = cx.background_spawn(async move {
            hub.call(|client| client.issue_evidence(&issue, || active.load(Ordering::Acquire)))
        });
        let completion = request.clone();
        let task = cx.spawn(async move |this, cx| {
            let result = pending.await;
            _ = this.update(cx, |this, cx| {
                this.finish_issue_evidence(completion, result, cx);
            });
        });
        self.issue_evidence.pending = Some(PendingRead {
            request,
            _task: task,
        });
        cx.notify();
    }

    fn refresh_issue_evidence(&mut self, cx: &mut Context<Self>) {
        self.issue_evidence.pending = None;
        self.read_issue_evidence(cx);
    }

    fn evidence_pending(&self) -> bool {
        self.issue_evidence.pending.is_some()
    }

    fn finish_issue_evidence(
        &mut self,
        request: EvidenceRequest,
        result: Result<IssueEvidenceRead, Error>,
        cx: &mut Context<Self>,
    ) {
        if !self
            .issue_evidence
            .pending
            .as_ref()
            .is_some_and(|pending| Arc::ptr_eq(&pending.request.current, &request.current))
        {
            return;
        }
        self.issue_evidence.pending = None;
        let Some(hub) = &self.hub else { return };
        let current = hub.snapshot();
        if !hub.account_changed()
            && current.generation() == request.generation
            && current.scope_epoch() == request.epoch
            && read_key(&current).as_ref() == Some(&request.key)
        {
            if request.write_sequence
                == self.issue_evidence.cache.write_sequence(&request.key.issue)
            {
                self.apply_evidence_result(&request.key, result, cx);
            } else {
                self.read_issue_evidence(cx);
            }
        }
    }

    fn issue_evidence_offline(&self) -> bool {
        self.issue_view
            .snapshot
            .as_ref()
            .is_some_and(|issue| *issue.status() == IssueStatus::Error(ReadError::Network))
    }

    fn apply_evidence_result(
        &mut self,
        key: &ReadKey,
        result: Result<IssueEvidenceRead, Error>,
        cx: &mut Context<Self>,
    ) {
        let supported = self.issue_evidence.cache.endpoint == Endpoint::Supported;
        let (notice, changed) = match result {
            Ok(IssueEvidenceRead::Entries(entries)) => {
                self.issue_evidence.cache.endpoint = Endpoint::Supported;
                let changed = self.issue_evidence.cache.store(key, entries, cx);
                let settled = self.follow_evidence_entries(&key.issue);
                (EvidenceNotice::None, changed || settled)
            }
            Ok(IssueEvidenceRead::UnmarkedNotFound) if !supported => {
                self.issue_evidence.cache.endpoint = Endpoint::Unsupported;
                (EvidenceNotice::None, false)
            }
            Ok(IssueEvidenceRead::Missing) => {
                self.issue_evidence.cache.endpoint = Endpoint::Supported;
                self.remove_issue_evidence(&key.issue, cx);
                return;
            }
            Ok(IssueEvidenceRead::UnmarkedNotFound) => (EvidenceNotice::Failed, false),
            Ok(IssueEvidenceRead::Unsupported) => {
                self.issue_evidence.cache.endpoint = Endpoint::Unsupported;
                self.issue_evidence.cache.rows.clear();
                self.issue_evidence.writes.reset();
                (EvidenceNotice::None, true)
            }
            Ok(IssueEvidenceRead::Retired) => return,
            Err(Error::SignInNeeded | Error::Forbidden | Error::DeviceRevoked) => {
                self.issue_evidence.cache.endpoint = Endpoint::Unknown;
                self.issue_evidence.cache.rows.clear();
                self.issue_evidence.writes.reset();
                self.issue_evidence.pending = None;
                (EvidenceNotice::None, true)
            }
            Err(_) if supported => (EvidenceNotice::Failed, false),
            Err(_) => (EvidenceNotice::None, false),
        };
        self.finish_evidence_display(notice, changed, cx);
    }

    fn finish_evidence_display(
        &mut self,
        notice: EvidenceNotice,
        changed: bool,
        cx: &mut Context<Self>,
    ) {
        let previous = std::mem::replace(&mut self.issue_view.issue_evidence.notice, notice);
        if changed {
            self.update_evidence_previews(cx);
        }
        if changed
            || previous != notice
            || notice == EvidenceNotice::Failed
            || self.issue_evidence.writes.awaiting_conflict_refresh()
        {
            cx.notify();
        }
    }

    fn remove_issue_evidence(&mut self, reference: &str, cx: &mut Context<Self>) {
        let mut changed = self.issue_evidence.writes.uploads.drop_issue(reference);
        let read = &mut self.issue_view.issue_evidence;
        let showing_issue = read.key.as_ref().is_some_and(|key| {
            key.issue.eq_ignore_ascii_case(reference)
                || key.identifier.eq_ignore_ascii_case(reference)
        });
        if showing_issue {
            self.issue_evidence.pending = None;
        }
        if showing_issue && read.notice != EvidenceNotice::Missing {
            if let Some(dialog) = &self.issue_evidence.writes.dialog {
                dialog.restore_focus_after_navigation(self.focus.clone(), cx);
            }
            self.issue_evidence.writes.leave_issue();
            read.notice = EvidenceNotice::Missing;
            changed = true;
        }
        if self.issue_evidence.cache.remove(reference).is_some() {
            self.update_evidence_previews(cx);
            changed = true;
        }
        if changed {
            cx.notify();
        }
    }

    fn follow_evidence_entries(&mut self, issue: &str) -> bool {
        let state = &mut self.issue_evidence;
        let showing = self
            .issue_view
            .issue_evidence
            .key
            .as_ref()
            .is_some_and(|key| key.issue == issue);
        state
            .cache
            .rows
            .iter()
            .find(|row| row.issue == issue)
            .is_some_and(|row| state.writes.follow_entries(row, showing))
    }

    fn apply_issue_evidence_entry(
        &mut self,
        issue: &str,
        data: IssueEvidence,
        cx: &mut Context<Self>,
    ) {
        if let Some(entries) = self.issue_evidence.cache.entries_for_write(issue) {
            let changed = if let Some(row) = entries.iter_mut().find(|row| row.data.id == data.id) {
                row.replace(data, true, cx)
            } else {
                entries.insert(0, Entry::new(data, cx));
                true
            };
            let settled = self.follow_evidence_entries(issue);
            if changed {
                self.update_evidence_previews(cx);
            }
            if changed || settled {
                cx.notify();
            }
        }
    }

    fn drop_issue_evidence_entry(&mut self, id: &str, cx: &mut Context<Self>) {
        if let Some(key) = &self.issue_view.issue_evidence.key
            && let Some(entries) = self.issue_evidence.cache.entries_for_write(&key.issue)
        {
            entries.retain(|row| row.data.id != id);
            self.issue_evidence
                .writes
                .uploads
                .drop_entry(&key.issue, id);
            self.update_evidence_previews(cx);
            cx.notify();
        }
    }

    fn apply_issue_evidence_upload(
        &mut self,
        issue: &str,
        id: &str,
        upload: IssueEvidenceUpload,
        cx: &mut Context<Self>,
    ) {
        if let Some(entry) = self
            .issue_evidence
            .cache
            .rows(issue)
            .and_then(|entries| entries.iter().find(|row| row.data.id == id))
            .filter(|entry| upload.media_revision > entry.data.media_revision)
        {
            let mut data = entry.data.clone();
            data.media = upload.media;
            data.media_revision = upload.media_revision;
            self.apply_issue_evidence_entry(issue, data, cx);
        }
    }

    fn drop_issue_evidence_image(&mut self, id: &str, image: &str, cx: &mut Context<Self>) {
        if let Some(key) = &self.issue_view.issue_evidence.key
            && let Some(entries) = self.issue_evidence.cache.entries_for_write(&key.issue)
            && let Some(entry) = entries.iter_mut().find(|row| row.data.id == id)
            && entry.confirm_image_absent(image, cx)
        {
            self.update_evidence_previews(cx);
            cx.notify();
        }
    }

    fn update_evidence_previews(&mut self, cx: &mut Context<Self>) {
        let media = self
            .issue_evidence
            .cache
            .rows
            .iter()
            .flat_map(|row| &row.entries)
            .flat_map(|entry| &entry.images)
            .map(|image| &image.media);
        self.media.retain_evidence_previews(media, cx);
        self.follow_evidence_viewer(cx);
    }

    pub(crate) fn issue_evidence_count(&self) -> Option<usize> {
        self.issue_evidence_rows().map(<[Entry]>::len)
    }

    pub(crate) fn issue_evidence_property(&self) -> Option<String> {
        let notice = self.issue_view.issue_evidence.notice;
        if self.issue_evidence.cache.endpoint != Endpoint::Supported
            || notice == EvidenceNotice::Missing
        {
            return None;
        }
        Some(match self.issue_evidence_count() {
            Some(1) => "1 item".into(),
            Some(count) => format!("{count} items"),
            None if notice == EvidenceNotice::Failed => "Unavailable".into(),
            None => "Loading…".into(),
        })
    }

    pub(crate) fn has_issue_evidence_section(&self) -> bool {
        self.issue_evidence_count().is_some_and(|count| count > 0)
            || self.can_add_issue_evidence()
            || (self.issue_evidence_count().is_none()
                && self.issue_view.issue_evidence.notice == EvidenceNotice::Failed)
    }

    fn issue_evidence_rows(&self) -> Option<&[Entry]> {
        let key = self.issue_view.issue_evidence.key.as_ref()?;
        self.issue_evidence.cache.rows(&key.issue)
    }

    pub(crate) fn issue_evidence_images(&self, entry: &str) -> Option<&[IssueImage]> {
        self.issue_evidence_rows()?
            .iter()
            .find(|row| row.data.id == entry)
            .map(|row| row.images.as_slice())
    }

    pub(crate) fn issue_evidence_focus_ids(&self) -> impl Iterator<Item = &str> {
        self.issue_evidence_rows()
            .into_iter()
            .flatten()
            .flat_map(|row| &row.images)
            .map(|image| image.media.media_id.as_str())
    }

    pub(crate) fn reset_issue_evidence(&mut self, cx: &mut Context<Self>) {
        self.issue_evidence.cache = Cache::default();
        self.issue_evidence.pending = None;
        self.issue_evidence.writes.reset();
        self.issue_view.issue_evidence = Read::default();
        self.clear_evidence_previews(cx);
        self.follow_evidence_viewer(cx);
    }
}

fn access_lost(snapshot: &HubSnapshot) -> bool {
    matches!(
        snapshot.status(),
        HubStatus::Error(ReadError::SignInNeeded | ReadError::Forbidden) | HubStatus::Stopped
    ) || snapshot.issue().is_some_and(|issue| {
        matches!(
            issue.status(),
            IssueStatus::Error(ReadError::SignInNeeded | ReadError::Forbidden)
        )
    })
}

fn read_key(snapshot: &HubSnapshot) -> Option<ReadKey> {
    if access_lost(snapshot) {
        return None;
    }
    let issue = snapshot.issue()?;
    let detail = issue.detail()?;
    if !can_read_evidence(issue) && *issue.status() != IssueStatus::Error(ReadError::Network) {
        return None;
    }
    Some(ReadKey {
        issue: detail.fields.id.clone(),
        identifier: detail.fields.identifier.clone(),
        revision: snapshot.issue_revision(),
        updated_at: issue.updated_at(),
    })
}

fn can_read_evidence(issue: &IssueSnapshot) -> bool {
    matches!(issue.status(), IssueStatus::Loaded | IssueStatus::Loading)
}
