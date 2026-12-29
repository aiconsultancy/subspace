//! The signed-in person's favourite documents, in their own order and the same
//! in every project.

pub(crate) mod view;

use gpui_kit::{Context, Task};
use subspace_api_client::{
    Client, collect_pages,
    documents::{DocumentPosition, DocumentWriteError, ProjectDocument},
};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use crate::{
    Projects,
    requests::{AccountScope, transient_read},
};

#[derive(Default)]
pub(crate) struct Favourites {
    /// `None` until a read has brought them, and from a service that keeps
    /// none.
    served: Option<Vec<ProjectDocument>>,
    /// The changes that the service has not answered, oldest first.
    pending: Vec<Change>,
    read: Option<Task<()>>,
    write: Option<Task<()>>,
}

#[derive(Clone)]
struct Change {
    document: ProjectDocument,
    to: To,
}

#[derive(Clone)]
enum To {
    /// The end of the list.
    End,
    Before(String),
    After(String),
    Nowhere,
}

impl Change {
    fn send(&self, client: &Client) -> Result<(), DocumentWriteError> {
        let place = match &self.to {
            To::End => None,
            To::Before(id) => Some(DocumentPosition::Before(id)),
            To::After(id) => Some(DocumentPosition::After(id)),
            To::Nowhere => return client.remove_document_favourite(&self.document.id),
        };
        client.set_document_favourite(&self.document.id, place)
    }

    fn apply(&self, list: &mut Vec<ProjectDocument>) {
        let id = &self.document.id;
        let at = list.iter().position(|row| row.id == *id);
        if matches!(self.to, To::End) && at.is_some() {
            return;
        }
        let row = at.map_or_else(|| self.document.clone(), |at| list.remove(at));
        let beside = |id: &str| list.iter().position(|row| row.id == *id);
        let place = match &self.to {
            To::Nowhere => return,
            To::End => None,
            To::Before(id) => beside(id),
            To::After(id) => beside(id).map(|at| at + 1),
        };
        list.insert(place.unwrap_or(list.len()), row);
    }

    /// What the person reads when the service has not done it.
    fn refused(&self, error: &DocumentWriteError) -> String {
        let title = &self.document.title;
        if matches!(error, DocumentWriteError::Unconfirmed) {
            return format!(
                "The change to “{title}” in your favourites could not be confirmed. Check the list before trying again."
            );
        }
        let not_done = match self.to {
            To::End => "added to your favourites",
            To::Nowhere => "removed from your favourites",
            To::Before(_) | To::After(_) => "moved",
        };
        format!("“{title}” was not {not_done}. {error}")
    }
}

impl Favourites {
    /// The list with the changes that are on their way, or `None` where there
    /// are no favourites to keep.
    fn shown(&self) -> Option<Vec<ProjectDocument>> {
        let mut list = self.served.clone()?;
        for change in &self.pending {
            change.apply(&mut list);
        }
        Some(list)
    }

    /// Whether the document is among them, as the list shows it.
    fn has(&self, id: &str) -> Option<bool> {
        let served = self.served.as_ref()?;
        let mut pending = self.pending.iter();
        let last = pending.rfind(|change| change.document.id == id);
        Some(match last {
            Some(change) => !matches!(change.to, To::Nowhere),
            None => served.iter().any(|row| row.id == id),
        })
    }
}

// qual:allow(coupling, oi) reason: "The Space binds the person's favourites to the account and its access."
impl Projects {
    /// Reads the favourites, in place of a read that is running: it may bring
    /// what there was before a change. A change on its way is followed by a
    /// read of its own.
    pub(crate) fn read_favourites(&mut self, cx: &mut Context<Self>) {
        if self.favourites.write.is_some() {
            return;
        }
        self.favourites.read = Some(AccountScope::of(self).spawn(
            |client| collect_pages(|page| client.document_favourites(page)),
            |this, result, cx| {
                let favourites = &mut this.favourites;
                favourites.read = None;
                match result {
                    Ok(rows) => {
                        favourites.served = Some(rows.into_iter().map(Into::into).collect());
                    }
                    Err(error) if transient_read(error) => {}
                    Err(_) => favourites.served = None,
                }
                cx.notify();
            },
            cx,
        ));
    }

    fn switch_favourite(&mut self, document: ProjectDocument, cx: &mut Context<Self>) {
        let to = match self.favourites.has(&document.id) {
            Some(true) => To::Nowhere,
            Some(false) => To::End,
            None => return,
        };
        self.change_favourites(Change { document, to }, cx);
    }

    /// Shows the change at once, and sends it after those before it.
    fn change_favourites(&mut self, change: Change, cx: &mut Context<Self>) {
        self.favourites.pending.push(change);
        if self.favourites.write.is_none() {
            self.send_favourite(cx);
        }
        cx.notify();
    }

    fn send_favourite(&mut self, cx: &mut Context<Self>) {
        let Some(change) = self.favourites.pending.first().cloned() else {
            self.read_favourites(cx);
            return;
        };
        let sent = change.clone();
        self.favourites.write = Some(AccountScope::of(self).spawn(
            move |client| sent.send(client),
            move |this, result, cx| {
                let favourites = &mut this.favourites;
                favourites.write = None;
                // A read from before it would take it back.
                favourites.read = None;
                favourites.pending.remove(0);
                match (result, &mut favourites.served) {
                    (Ok(()), Some(served)) => change.apply(served),
                    (Ok(()), None) => {}
                    (Err(error), _) => {
                        let refused = Toast::error(change.refused(&error));
                        cx.emit(DashboardEvent::Toast(refused));
                    }
                }
                this.send_favourite(cx);
                cx.notify();
            },
            cx,
        ));
    }
}

#[cfg(test)]
mod tests;
