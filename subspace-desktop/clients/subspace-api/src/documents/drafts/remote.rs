//! Reconcile the outbox with the project route using the server's draft token.

use serde::Deserialize;
use serde_json::json;
use ureq::http::StatusCode;
use uuid::Uuid;

use super::{
    Delivery, DocumentDraft, DocumentDraftSession, DraftResult, DraftText,
    publish::revision_error,
    server_draft::{ServerDocumentDraft, fingerprint, same_text},
    storage,
};
use crate::{
    Error,
    documents::{
        DocumentRefusal, DocumentWriteError,
        requests::{Request, WriteMethod},
    },
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemoteState {
    pub latest_revision: u32,
    draft: Option<ServerDocumentDraft>,
}

#[derive(Clone, Copy)]
pub(super) enum Finish {
    Publish(Option<u32>),
    Discard,
}

/// A 409 means the draft or document moved after it was read. Every attempt
/// starts by reading both, so another one succeeds or names what changed.
pub(super) fn once_more<T>(attempt: impl Fn() -> DraftResult<T>) -> DraftResult<T> {
    match attempt() {
        Err(DocumentWriteError::Refused(error)) if error.status == StatusCode::CONFLICT => {
            attempt()
        }
        result => result,
    }
}

impl DocumentDraftSession {
    /// `None` if the service has no draft routes, unlike one that has no draft
    /// now.
    pub(super) fn available<T>(&self, result: DraftResult<T>) -> DraftResult<Option<T>> {
        match result {
            Err(DocumentWriteError::Read(Error::Unsupported)) => Ok(None),
            Err(DocumentWriteError::Refused(refusal))
                if refusal.status == StatusCode::NOT_FOUND =>
            {
                Err(self.why_refused(refusal))
            }
            result => result.map(Some),
        }
    }

    /// The service refuses a document that cannot be edited, but does not say if
    /// that is because it is archived.
    fn why_refused(&self, refusal: DocumentRefusal) -> DocumentWriteError {
        match self.client.read_core_document(&self.document) {
            Ok(current) if current.archived_at.is_some() => DocumentWriteError::Archived {
                current: Box::new(current),
            },
            _ => refusal.into(),
        }
    }

    pub(super) fn refresh(&self) -> DraftResult<Option<DocumentDraft>> {
        let before = storage::read(&self.file)?;
        if let Some(unsent) = before
            .as_ref()
            .filter(|draft| !matches!(draft.delivery, Delivery::Server { .. }))
        {
            return self.sync_draft(unsent.clone()).map(Some);
        }
        let remote = self.available(self.read_remote())?;
        self.with_storage_lock(|| {
            let retained = storage::read(&self.file)?;
            let Some(state) = remote else {
                return retained
                    .map(|draft| self.store_delivery(draft, Delivery::Device))
                    .transpose();
            };
            // The server has all the text kept here, unless typing went on during the request.
            match (state.draft, retained) {
                (_, retained) if retained != before => Ok(retained),
                (Some(remote), Some(draft)) if same_text(&remote, &draft) => {
                    let token = remote.token;
                    self.store_delivery(draft, Delivery::Server { token })
                        .map(Some)
                }
                (Some(remote), retained) => {
                    let set_aside = retained.map(|draft| draft.set_aside).unwrap_or_default();
                    self.store_remote(remote, set_aside).map(Some)
                }
                (None, _) => {
                    storage::remove(&self.file)?;
                    Ok(None)
                }
            }
        })
    }

    /// The text stays, and with it all that is noted about it.
    fn store_delivery(
        &self,
        mut draft: DocumentDraft,
        delivery: Delivery,
    ) -> DraftResult<DocumentDraft> {
        if draft.delivery != delivery {
            draft.delivery = delivery;
            storage::write(&self.file, &draft)?;
        }
        Ok(draft)
    }

    pub(super) fn store_remote(
        &self,
        remote: ServerDocumentDraft,
        set_aside: Vec<DraftText>,
    ) -> DraftResult<DocumentDraft> {
        let draft = DocumentDraft {
            title: remote.title,
            content: remote.content,
            base_revision: remote.base_revision,
            set_aside,
            maybe_published: false,
            delivery: Delivery::Server {
                token: remote.token,
            },
            generation: Some(Uuid::new_v4()),
        };
        storage::write(&self.file, &draft)?;
        Ok(draft)
    }

    pub(super) fn sync_draft(&self, draft: DocumentDraft) -> DraftResult<DocumentDraft> {
        if draft.delivery == Delivery::Device {
            return Ok(draft);
        }
        let token = self.available(once_more(|| self.deliver(&draft)))?;
        let delivery = token.map_or(Delivery::Device, |token| Delivery::Server { token });
        self.set_delivery(&draft, delivery)
    }

    fn deliver(&self, draft: &DocumentDraft) -> DraftResult<String> {
        let state = self.read_remote()?;
        let mut latest = state.latest_revision;
        if let Some(remote) = state.draft {
            if !remote.belongs_to(draft) && !remote.may_be_replaced_by(draft) {
                return Err(DocumentWriteError::OtherDraft {
                    draft: Box::new(remote),
                });
            }
            if same_text(&remote, draft) {
                return Ok(remote.token);
            }
            if remote.base_revision == draft.base_revision {
                return self.send_draft(draft, Some(&remote));
            }
            self.require_latest(draft, latest)?;
            // The server never changes a draft's base, so a rebased draft replaces it.
            latest = self
                .finish_remote(Finish::Discard, &remote.token)?
                .latest_revision;
        }
        self.require_latest(draft, latest)?;
        self.send_draft(draft, None)
    }

    fn send_draft(
        &self,
        draft: &DocumentDraft,
        remote: Option<&ServerDocumentDraft>,
    ) -> DraftResult<String> {
        let token = remote.map(|remote| remote.token.clone());
        // A discard deletes the draft that `token` names. One that is only
        // to be replaced stays apart until the replacement has gone through.
        let (kept, replaces) = if remote.is_some_and(|remote| remote.belongs_to(draft)) {
            (token.clone(), None)
        } else {
            (None, token.clone())
        };
        let pending = |attempted| Delivery::Pending {
            token: kept.clone(),
            replaces: replaces.clone(),
            attempted,
        };
        let sent = fingerprint(draft.base_revision, &draft.title, &draft.content);
        let current = self.set_delivery(draft, pending(Some(sent)))?;
        if current.delivery == Delivery::Device {
            return Err(Error::Unsupported.into());
        }
        let mut body = json!({"title":draft.title, "content":draft.content, "baseRevision":draft.base_revision});
        if let Some(token) = token {
            body["token"] = json!(token);
        }
        let result = self.write_remote(self.path()?, body, WriteMethod::Put);
        if result.as_ref().is_err_and(|error| !error.retryable()) {
            self.set_delivery(draft, pending(None))?;
        }
        result?
            .draft
            .filter(|remote| same_text(remote, draft))
            .map(|remote| remote.token)
            .ok_or(DocumentWriteError::Unconfirmed)
    }

    fn require_latest(&self, draft: &DocumentDraft, latest: u32) -> DraftResult<()> {
        if latest == draft.base_revision {
            return Ok(());
        }
        let current = self.client.read_core_document(&self.document)?;
        Err(revision_error(draft, current, None).unwrap_or(DocumentWriteError::DraftChanged))
    }

    fn path(&self) -> Result<Vec<&str>, Error> {
        let project = self.project.as_deref().ok_or(Error::Unsupported)?;
        Ok(vec![
            "projects",
            project,
            "document-drafts",
            "project",
            &self.document,
        ])
    }

    fn read_remote(&self) -> DraftResult<RemoteState> {
        self.client.read_optional(&self.path()?)
    }

    pub(super) fn finish_remote(&self, action: Finish, token: &str) -> DraftResult<RemoteState> {
        let mut path = self.path()?;
        let mut body = json!({"token":token});
        path.push(match action {
            Finish::Publish(version) => {
                if let Some(version) = version {
                    body["documentVersion"] = json!(version);
                }
                "publish"
            }
            Finish::Discard => "discard",
        });
        self.write_remote(path, body, WriteMethod::Post)
    }

    fn write_remote(
        &self,
        path: Vec<&str>,
        body: serde_json::Value,
        method: WriteMethod,
    ) -> DraftResult<RemoteState> {
        let request = Request {
            path,
            body,
            ..Default::default()
        };
        self.client.write_optional(&request, method)
    }

    /// Discard the server draft, if it still is this one and the service keeps any.
    pub(super) fn discard_remote(&self, draft: &DocumentDraft) -> DraftResult<()> {
        let discard = || {
            if draft.delivery != Delivery::Device
                && let Some(remote) = self.read_remote()?.draft
                && remote.belongs_to(draft)
            {
                self.finish_remote(Finish::Discard, &remote.token)?;
            }
            Ok(())
        };
        match self.available(discard()) {
            // It has changed since it was read.
            Err(DocumentWriteError::Refused(error)) if error.status == StatusCode::CONFLICT => {
                Ok(())
            }
            result => result.map(drop),
        }
    }

    pub(super) fn keep_on_device(&self, draft: &DocumentDraft) -> DraftResult<DocumentDraft> {
        self.set_delivery(draft, Delivery::Device)
    }

    /// Typing can advance while delivery runs. Apply only the receipt to that edit.
    pub(super) fn set_delivery(
        &self,
        sent: &DocumentDraft,
        delivery: Delivery,
    ) -> DraftResult<DocumentDraft> {
        self.with_storage_lock(|| {
            let current = storage::read(&self.file)?.ok_or(DocumentWriteError::DraftChanged)?;
            if current.delivery == Delivery::Device {
                return Ok(current);
            }
            let delivery = match delivery {
                Delivery::Server { .. } if current.generation != sent.generation => {
                    delivery.pending()
                }
                _ => delivery,
            };
            self.store_delivery(current, delivery)
        })
    }
}
