//! Reads for the list inspector without changing the hub's open issue.

use super::{
    Hub, ReadPriority, Shared, lock,
    worker::{Job, Task},
};
use crate::model::IssueDetail;
use std::sync::Mutex;
use tokio::sync::oneshot;

pub struct IssuePeek {
    pub detail: IssueDetail,
    pub milestone: Option<String>,
}

pub(super) struct Read {
    identifier: String,
    reply: Mutex<Option<oneshot::Sender<IssuePeek>>>,
}

impl Hub {
    /// Reads details for a selected row through the same scoped queue as the list.
    pub async fn issue_peek(&self, identifier: String) -> Option<IssuePeek> {
        let (reply, receive) = oneshot::channel();
        {
            let mut state = lock(&self.0.state);
            if self.account_changed() || !state.references_live() {
                return None;
            }
            let read = Read {
                identifier,
                reply: Mutex::new(Some(reply)),
            };
            self.0
                .enqueue(&mut state, Task::IssuePeek(read), ReadPriority::Visible);
        }
        receive.await.ok()
    }
}

pub(super) fn load(shared: &Shared, job: &Job, read: &Read) {
    let Some(reply) = lock(&read.reply).take() else {
        return;
    };
    let wanted = || {
        let state = lock(&shared.state);
        !reply.is_closed()
            && !shared.client.account_changed()
            && state.references_live()
            && job.current(&state)
    };
    if !wanted() {
        return;
    }
    let Ok(mut detail) = shared.client.issue(&read.identifier) else {
        return;
    };
    if !wanted() {
        return;
    }
    if detail.relations.is_none() && shared.client.service() == crate::Backend::Subspace {
        detail.relations = shared
            .client
            .relations(&read.identifier, &super::issue::initial_relations_page())
            .ok();
    }
    let milestone = detail.fields.milestone_id.as_deref().and_then(|id| {
        shared
            .client
            .issue_milestone_name(&detail.fields.project_key, id)
            .ok()
            .flatten()
    });
    if wanted() {
        _ = reply.send(IssuePeek { detail, milestone });
    }
}
