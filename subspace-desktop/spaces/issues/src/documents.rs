pub(crate) mod evidence;
mod view;
pub(crate) use view::{issue_markdown, markdown_with_tiles, reader, section};

use std::time::Instant;

use gpui_kit::{AppContext as _, Context, Task};
use subspace_api_client::{
    Backend, Error,
    documents::{DocumentLink, DocumentRead, DocumentSummary, DocumentTarget},
    hub::IssueSnapshot,
    model::{IssueMedia, Page},
};
use subspace_framework::dashboard::{DashboardEvent, ReturnPoint};

use crate::Issues;

#[derive(Default)]
pub(crate) struct IssueDocuments {
    read: Option<(String, Option<Instant>)>,
    rows: Vec<DocumentSummary>,
    next: Option<String>,
    error: Option<Error>,
    task: Option<Task<()>>,
}

pub(crate) struct Reader {
    target: DocumentTarget,
    origin: Option<ReturnPoint>,
    content: Option<Result<DocumentRead, Error>>,
    evidence: evidence::Evidence,
    _task: Task<()>,
}

impl Reader {
    pub(crate) fn image(&self, id: &str) -> Option<&IssueMedia> {
        let read = self.content.as_ref()?.as_ref().ok()?;
        read.screenshots
            .as_ref()
            .ok()?
            .iter()
            .find(|image| image.media_id == id)
    }
}

// qual:allow(coupling, oi) reason: "These reads belong to the board's selected issue, active hub and document reader."
impl Issues {
    pub(crate) fn follow_documents(&mut self, issue: &IssueSnapshot, cx: &mut Context<Self>) {
        let Some(detail) = issue.detail() else { return };
        let read = (detail.fields.id.clone(), issue.updated_at());
        if self.issue_view.documents.read.as_ref() == Some(&read) {
            return;
        }
        self.issue_view.documents = IssueDocuments {
            read: Some(read),
            ..Default::default()
        };
        self.read_issue_documents(false, cx);
    }

    fn read_issue_documents(&mut self, more: bool, cx: &mut Context<Self>) {
        let documents = &mut self.issue_view.documents;
        let Some(key) = documents.read.clone() else {
            return;
        };
        let Some(hub) = self.hub.clone() else { return };
        if documents.task.is_some() {
            return;
        }
        let cursor = more.then(|| documents.next.clone()).flatten();
        documents.error = None;
        let read_key = key.clone();
        let read =
            cx.background_spawn(async move { hub.issue_documents(&read_key.0, cursor.as_deref()) });
        documents.task = Some(cx.spawn(async move |this, cx| {
            let result = read.await;
            _ = this.update(cx, |this, cx| {
                let documents = &mut this.issue_view.documents;
                if documents.read.as_ref() == Some(&key) {
                    documents.finish(result, more);
                    cx.notify();
                }
            });
        }));
        cx.notify();
    }

    pub(crate) fn open_document_link(&mut self, url: &str, cx: &mut Context<Self>) -> bool {
        let Some(link) = DocumentLink::from_url(url) else {
            return false;
        };
        self.poll_hub(cx);
        if self.hub.is_none() || self.editor.is_some() || self.inline_navigation_blocked(cx) {
            return false;
        }
        let origin = self.back.take_arrival();
        self.read_document(DocumentTarget::Reference(link), origin, cx);
        true
    }

    pub(crate) fn follow_document_url(&mut self, url: &str, cx: &mut Context<Self>) -> bool {
        let Some(link) = DocumentLink::from_url(url) else {
            return false;
        };
        if self.editor.is_none() && !self.inline_navigation_blocked(cx) {
            let origin = self
                .document
                .as_ref()
                .and_then(|reader| reader.origin.clone());
            self.read_document(DocumentTarget::Reference(link), origin, cx);
        }
        true
    }

    fn open_issue_document(&mut self, item: &DocumentSummary, cx: &mut Context<Self>) {
        let Some(hub) = self.hub.as_ref() else { return };
        let Some((issue, _)) = self.issue_view.documents.read.as_ref() else {
            return;
        };
        let target = match hub.service() {
            Backend::Subspace => {
                let Some(link) = item.reference.as_deref().and_then(DocumentLink::parse) else {
                    return;
                };
                DocumentTarget::Reference(link)
            }
            Backend::Nett => DocumentTarget::NettIssue {
                issue: issue.clone(),
                document: item.id.clone(),
            },
        };
        if !self.inline_navigation_blocked(cx) {
            self.read_document(target, None, cx);
        }
    }

    fn read_document(
        &mut self,
        target: DocumentTarget,
        origin: Option<ReturnPoint>,
        cx: &mut Context<Self>,
    ) {
        let Some(hub) = self.hub.clone() else { return };
        let requested = target.clone();
        let read = cx.background_spawn(async move { hub.read_document(&requested) });
        let key = target.clone();
        let task = cx.spawn(async move |this, cx| {
            let result = read.await;
            _ = this.update(cx, |this, cx| {
                if let Some(reader) = &mut this.document
                    && reader.target == key
                {
                    reader.content = Some(result);
                    cx.notify();
                }
            });
        });
        if let Some(mut previous) = self.document.take() {
            previous.evidence.clear(cx);
        }
        self.document = Some(Reader {
            target,
            origin,
            content: None,
            evidence: evidence::Evidence::default(),
            _task: task,
        });
        cx.notify();
    }

    pub(crate) fn close_document(&mut self, cx: &mut Context<Self>) {
        let origin = self.document.take().and_then(|mut reader| {
            reader.evidence.clear(cx);
            reader.origin
        });
        if let Some(origin) = origin {
            cx.emit(DashboardEvent::Return(origin));
        }
        cx.notify();
    }

    pub(crate) fn clear_document(&mut self, cx: &mut gpui_kit::App) {
        if let Some(mut reader) = self.document.take() {
            reader.evidence.clear(cx);
        }
    }
}

impl IssueDocuments {
    pub(crate) fn has_rows(&self) -> bool {
        !self.rows.is_empty()
    }

    fn finish(&mut self, result: Result<Page<DocumentSummary>, Error>, more: bool) {
        self.task = None;
        match result {
            Ok(page) => {
                if !more {
                    self.rows.clear();
                }
                self.rows.extend(page.items);
                self.next = page.next_cursor;
            }
            Err(error) => self.error = Some(error),
        }
    }
}
