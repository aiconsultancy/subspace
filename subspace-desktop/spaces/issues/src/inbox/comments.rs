//! Read only the selected notification's comment. A second selection or
//! a change of account retires the first read, even for the same comment.

use std::collections::HashSet;

use gpui_kit::{AppContext as _, Context, Task};
use subspace_api_client::{
    Backend, Client, Error, documents::DocumentHomeKind, model::Notification,
};

use super::{Record, Target};
use crate::Issues;
use subspace_api_client::notifications::comment_excerpt;

#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) struct Source {
    pub(crate) target: Target,
    pub(crate) id: String,
}

impl Source {
    pub(crate) fn of(item: &Notification) -> Option<Self> {
        Some(Self {
            target: Target::of(item)?,
            id: item.comment_id.clone()?,
        })
    }

    fn decision(&self, client: &Client, id: &str) -> Result<(String, String, bool), Error> {
        let item = client.decision_comment(id, &self.id)?;
        if item.id != self.id
            || item.decision_id.as_ref().is_some_and(|d| d != id)
            || item.deleted()
        {
            return Err(Error::NotFound);
        }
        Ok((item.body, item.parent_comment_id.unwrap_or(item.id), false))
    }

    fn details(&self, client: &Client) -> Result<(String, String, bool), Error> {
        Ok(match &self.target {
            Target::Issue(id) => {
                let item = client.issue_comment(id, &self.id)?;
                if item.id != self.id || item.issue_id != *id || item.deleted_at.is_some() {
                    return Err(Error::NotFound);
                }
                let fields = item.fields;
                (
                    fields.body,
                    fields.parent_comment_id.unwrap_or(fields.id),
                    fields.resolved,
                )
            }
            Target::Decision(id) => return self.decision(client, id),
            Target::Document(id) => {
                let item = client.document_comment(id, &self.id)?;
                if item.id != self.id || item.deleted_at.is_some() {
                    return Err(Error::NotFound);
                }
                let fields = item.fields;
                let Some(root) = fields.parent_comment_id else {
                    return Ok((fields.body, fields.id, fields.resolved));
                };
                // A notification quotes a reply, but the thread's root decides
                // whether the person can answer it.
                let closed = !document_root_open(client, id, &root).unwrap_or(false);
                (fields.body, root, closed)
            }
        })
    }

    fn read(&self, client: &Client) -> Result<Comment, Error> {
        let (body, root, resolved) = self.details(client)?;
        let body = comment_excerpt(&body);
        let body = if body.is_empty() {
            "Open the discussion to see this comment.".into()
        } else {
            body
        };
        Ok(Comment {
            body,
            root,
            resolved,
        })
    }
}

pub(crate) struct Comment {
    pub(crate) body: String,
    pub(super) root: String,
    resolved: bool,
}

pub(crate) struct Preview {
    pub(crate) source: Source,
    pub(crate) result: Option<Result<Comment, Error>>,
    _task: Task<()>,
}

// qual:allow(coupling, oi) reason: "The board binds the selected notification to a scoped background read and the current project permissions."
impl Issues {
    /// Reads what the inspector shows of the selected notification: its
    /// record and its comment.
    pub(crate) fn preview_selection(&mut self, refresh: bool, cx: &mut Context<Self>) {
        self.read_inbox_records(&HashSet::new(), cx);
        let ids = self.chosen_inbox_ids();
        let source = match ids.as_slice() {
            [id] if subspace_api_client::backend() == Backend::Subspace => {
                self.inbox.notification(id).and_then(Source::of)
            }
            _ => None,
        };
        let (Some(source), Some(hub)) = (source, self.inbox.hub()) else {
            self.inbox.preview = None;
            return;
        };
        if let Some(old) = &self.inbox.preview
            && old.source == source
            && (!refresh || old.result.is_none())
        {
            return;
        }
        let era = self.inbox.era();
        let selected = source.clone();
        let task = cx.spawn(async move |this, cx| {
            let requested = selected.clone();
            let result = cx
                .background_spawn(async move { hub.call(|client| requested.read(client)) })
                .await;
            _ = this.update(cx, |this, cx| {
                if this.inbox.current(era)
                    && let Some(preview) = &mut this.inbox.preview
                    && preview.source == selected
                {
                    preview.result = Some(result);
                    cx.notify();
                }
            });
        });
        self.inbox.preview = Some(Preview {
            source,
            result: None,
            _task: task,
        });
        cx.notify();
    }

    pub(crate) fn reply_root(&self, source: &Source) -> Option<&str> {
        let preview = self
            .inbox
            .preview
            .as_ref()
            .filter(|p| p.source == *source)?;
        let comment = preview.result.as_ref()?.as_ref().ok()?;
        let project_id = match self.inbox.records.get(&source.target)? {
            Record::Issue(issue) if issue.fields.archived_at.is_none() => &issue.fields.project_id,
            Record::Issue(_) => return None,
            Record::Decision(decision) => &decision.item.project_id,
            Record::Document(document) if document.archived_at.is_none() => {
                let home = document.home.as_ref()?;
                match home.kind {
                    DocumentHomeKind::Project => &home.id,
                    DocumentHomeKind::Initiative => {
                        let access = home.initiative_access.as_ref()?;
                        return (access.can_edit_work
                            && !access.archived
                            && !comment.resolved
                            && self.is_ready())
                        .then_some(&comment.root);
                    }
                    _ => return None,
                }
            }
            Record::Document(_) => return None,
        };
        let writable = self
            .projects
            .iter()
            .any(|p| p.id == *project_id && p.can_edit_work());
        (writable && !comment.resolved && self.is_ready()).then_some(&comment.root)
    }
}

/// The notification can point at a reply. Only the root can accept another.
pub(super) fn document_root_open(
    client: &Client,
    document: &str,
    root: &str,
) -> Result<bool, Error> {
    let comment = client.document_comment(document, root)?;
    Ok(comment.id == root
        && comment.parent_comment_id.is_none()
        && comment.deleted_at.is_none()
        && !comment.resolved)
}
