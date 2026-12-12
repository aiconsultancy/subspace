//! The issue's reversible attachment removals. A separate read epoch keeps
//! an in-flight page from replacing the result of a remove or restore.

use std::{sync::Arc, time::Instant};

use super::{Endpoint, Read, reload_files};
use crate::{
    Backend, Error, PageRequest,
    hub::{
        Hub, HubError, ReadPriority, Shared, lock,
        worker::{Job, Task},
    },
    model::IssueMedia,
};

#[derive(Clone, Default)]
pub struct RemovedAttachments {
    items: Vec<IssueMedia>,
    endpoint: Endpoint,
    read: Read,
    cursor: Option<String>,
    scan: u64,
    undo: Option<IssueMedia>,
    restoring: Option<String>,
}

impl RemovedAttachments {
    pub fn items(&self) -> &[IssueMedia] {
        &self.items
    }

    pub fn undo(&self) -> Option<&str> {
        if self.endpoint == Endpoint::Listed {
            self.undo.as_ref().map(|media| media.media_id.as_str())
        } else {
            None
        }
    }

    pub fn is_idle(&self) -> bool {
        self.endpoint != Endpoint::Missing && self.read == Read::Idle
    }

    pub fn is_loading(&self) -> bool {
        self.read == Read::Loading
    }

    pub fn is_failed(&self) -> bool {
        self.read == Read::Failed
    }

    pub fn legacy_removal_only(&self) -> bool {
        self.endpoint == Endpoint::Missing
    }

    pub fn has_more(&self) -> bool {
        self.cursor.is_some()
    }

    pub fn restoring(&self) -> bool {
        self.restoring.is_some()
    }

    pub(super) fn removed(&mut self, media: &IssueMedia) {
        if media.is_subspace_file() && self.endpoint != Endpoint::Missing {
            self.undo = Some(media.clone());
            if self.endpoint == Endpoint::Listed {
                self.items.retain(|item| item.media_id != media.media_id);
                self.items.insert(0, media.clone());
            }
        }
        self.refresh();
    }

    pub(super) fn refresh(&mut self) {
        self.scan = self.scan.wrapping_add(1);
        self.read = Read::Idle;
        self.cursor = None;
    }

    fn begin_restore(&mut self, id: &str) -> Option<IssueMedia> {
        if self.endpoint != Endpoint::Listed || self.restoring() {
            return None;
        }
        let media = self
            .items
            .iter()
            .chain(&self.undo)
            .find(|item| item.media_id == id)?;
        self.restoring = Some(id.to_owned());
        Some(media.clone())
    }

    fn finish_restore(&mut self, id: &str, restored: bool) {
        self.restoring = None;
        self.refresh();
        if restored {
            self.items.retain(|row| row.media_id != id);
            if self.undo() == Some(id) {
                self.undo = None;
            }
        }
    }
}

impl Hub {
    pub fn load_removed_attachments(&self, more: bool) -> Result<(), HubError> {
        if self.0.client.service() != Backend::Subspace {
            return Ok(());
        }
        let mut state = lock(&self.0.state);
        state.running()?;
        let Some(issue) = state
            .snapshot
            .issue
            .as_mut()
            .filter(|issue| issue.detail.is_some())
        else {
            return Ok(());
        };
        let recovery = &mut issue.files.recovery;
        if recovery.endpoint == Endpoint::Missing
            || recovery.is_loading()
            || (more && !recovery.has_more())
        {
            return Ok(());
        }
        let cursor = more.then(|| recovery.cursor.clone()).flatten();
        recovery.read = Read::Loading;
        let task = Task::RemovedFiles(issue.identifier.clone(), cursor, recovery.scan);
        state.changed();
        self.0.enqueue(&mut state, task, ReadPriority::Visible);
        Ok(())
    }

    pub fn restore_attachment(&self, id: &str) {
        let mut state = lock(&self.0.state);
        let generation = state.snapshot.generation;
        let revision = state.issue_revision;
        let Some(issue) = state.snapshot.issue.as_mut() else {
            return;
        };
        let Some(media) = issue.files.recovery.begin_restore(id) else {
            return;
        };
        issue.files.notice = None;
        let identifier = issue.identifier.clone();
        state.changed();
        let shared = Arc::clone(&self.0);
        std::thread::spawn(move || {
            let restored = shared
                .client
                .restore_attachment(&identifier, &media)
                .is_ok();
            let mut state = lock(&shared.state);
            if !state.issue_current(generation, revision) {
                return;
            }
            let Some(issue) = state.snapshot.issue.as_mut() else {
                return;
            };
            issue
                .files
                .recovery
                .finish_restore(&media.media_id, restored);
            issue.files.notice = Some(if restored {
                "Attachment restored."
            } else {
                "Couldn’t restore the attachment. Try again."
            });
            reload_files(&shared, &mut state);
            state.changed();
        });
    }
}

pub(in crate::hub) fn load(
    shared: &Shared,
    job: &Job,
    reference: &str,
    cursor: Option<&str>,
    scan: u64,
) {
    let sent = Instant::now();
    let result = shared.client.removed_attachments(
        reference,
        &PageRequest {
            cursor: cursor.map(str::to_owned),
            ..PageRequest::default()
        },
    );
    let Some((mut state, _)) = crate::hub::renewal::read_back(shared, job, sent, &result) else {
        return;
    };
    let Some(issue) = state.snapshot.issue.as_mut() else {
        return;
    };
    let recovery = &mut issue.files.recovery;
    if recovery.scan != scan {
        return;
    }
    match result {
        Ok(mut page) => {
            recovery.endpoint = Endpoint::Listed;
            if cursor.is_none() {
                recovery.items = page.items;
            } else {
                page.items.retain(|item| {
                    !recovery
                        .items
                        .iter()
                        .any(|old| old.media_id == item.media_id)
                });
                recovery.items.append(&mut page.items);
            }
            recovery.cursor = page
                .next_cursor
                .filter(|next| Some(next.as_str()) != cursor);
            if recovery.cursor.is_none()
                && let Some(id) = recovery.undo()
                && !recovery.items.iter().any(|item| item.media_id == id)
            {
                recovery.undo = None;
            }
            recovery.read = Read::Loaded;
        }
        Err(Error::NotFound | Error::UnexpectedStatus(405 | 501)) => {
            *recovery = RemovedAttachments {
                endpoint: Endpoint::Missing,
                ..RemovedAttachments::default()
            };
        }
        Err(_) => recovery.read = Read::Failed,
    }
    state.changed();
}
