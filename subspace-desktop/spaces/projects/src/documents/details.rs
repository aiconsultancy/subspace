//! What the service lists of an open document: where it is used, and its
//! revisions. Each list is read on its own once the text has come.

pub(super) mod uses;
pub(super) mod view;

use gpui_kit::{Context, Task};
use subspace_api_client::{
    Client, Error, PageRequest, documents::DocumentRevisionSummary, model::Page,
};

use self::uses::Uses;
use crate::{
    Projects,
    requests::{ProjectScope, transient_read},
};

#[derive(Default)]
pub(super) struct Details {
    uses: Listing<Uses>,
    /// Newest first.
    revisions: Listing<Page<DocumentRevisionSummary>>,
    /// The reads of the issues' states.
    states: Vec<Task<()>>,
}

/// One list, as its last read left it.
struct Listing<T> {
    value: Option<T>,
    error: Option<String>,
    task: Option<Task<()>>,
}

// qual:allow(dry, boilerplate) reason: "A derive would ask for a default of what is listed, which a page of revisions has not."
impl<T> Default for Listing<T> {
    fn default() -> Self {
        Self {
            value: None,
            error: None,
            task: None,
        }
    }
}

impl<T> Listing<T> {
    /// `join` puts what came with what there was. A failed read keeps the
    /// list unless the service refused it, and a service without such a list
    /// leaves no trace of one.
    fn finish(&mut self, result: Result<T, Error>, join: impl FnOnce(Option<T>, T) -> T) {
        self.task = None;
        self.error = None;
        match result {
            Ok(value) => self.value = Some(join(self.value.take(), value)),
            Err(Error::NotFound | Error::Unsupported) => self.value = None,
            Err(error) => {
                if !transient_read(error) {
                    self.value = None;
                }
                self.error = Some(error.to_string());
            }
        }
    }
}

impl Details {
    pub(super) fn reading(&self) -> bool {
        self.uses.task.is_some() || self.revisions.task.is_some()
    }

    /// Leaves no read running, as its reply would come to the wrong project.
    pub(super) fn stop(&mut self) {
        self.uses.task = None;
        self.revisions.task = None;
        self.states.clear();
    }
}

// qual:allow(coupling, oi) reason: "The Space binds each list's read to its account, project and document tab."
impl Projects {
    /// Reads the lists of the document `id` again, if the service has them.
    pub(super) fn read_details(&mut self, id: &str, cx: &mut Context<Self>) {
        let tab = self.documents.open.get_mut(id);
        if tab.is_some_and(|tab| tab.record().is_some()) {
            self.read_uses(id, cx);
            self.read_revisions(id, false, cx);
        }
    }

    fn read_uses(&mut self, id: &str, cx: &mut Context<Self>) {
        let document = id.to_owned();
        self.read_listing(
            id,
            |details| &mut details.uses,
            Uses::read,
            move |this, result, cx| {
                let Some(tab) = this.documents.open.get_mut(&document) else {
                    return;
                };
                let details = &mut tab.details;
                details
                    .uses
                    .finish(result, |before, uses| uses.replacing(before));
                details.states.clear();
                let shown = details.uses.value.as_ref().map(Uses::shown_keys);
                this.read_issue_states(&document, shown.unwrap_or_default(), cx);
            },
            cx,
        );
    }

    fn show_more_uses(&mut self, id: &str, cx: &mut Context<Self>) {
        let uses = self.documents.open.get_mut(id);
        if let Some(uses) = uses.and_then(|tab| tab.details.uses.value.as_mut()) {
            let more = uses.show_more();
            self.read_issue_states(id, more, cx);
            cx.notify();
        }
    }

    /// Reads the first revisions again, or `more` of them.
    fn read_revisions(&mut self, id: &str, more: bool, cx: &mut Context<Self>) {
        let Some(tab) = self.documents.open.get_mut(id) else {
            return;
        };
        let mut request = PageRequest::default();
        if more {
            let page = tab.details.revisions.value.as_ref();
            request.cursor = page.and_then(|page| page.next_cursor.clone());
        }
        let document = id.to_owned();
        self.read_listing(
            id,
            |details| &mut details.revisions,
            move |client, document| client.document_revisions(document, &request),
            move |this, result, _| {
                if let Some(tab) = this.documents.open.get_mut(&document) {
                    tab.details
                        .revisions
                        .finish(result, |before, page| match before {
                            Some(mut before) if more => {
                                before.items.extend(page.items);
                                before.next_cursor = page.next_cursor;
                                before
                            }
                            _ => page,
                        });
                }
            },
            cx,
        );
    }

    fn read_listing<T: Send + 'static>(
        &mut self,
        id: &str,
        listing: fn(&mut Details) -> &mut Listing<T>,
        read: impl FnOnce(&Client, &str) -> Result<T, Error> + Send + 'static,
        done: impl FnOnce(&mut Self, Result<T, Error>, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let (Some(scope), Some(tab)) = (
            ProjectScope::selected(self),
            self.documents.open.get_mut(id),
        ) else {
            return;
        };
        let listing = listing(&mut tab.details);
        if listing.task.is_some() {
            return;
        }
        let document = id.to_owned();
        listing.task = Some(scope.spawn(
            move |client, _| read(&client, &document),
            move |this, result, cx| {
                done(this, result, cx);
                cx.notify();
            },
            cx,
        ));
        cx.notify();
    }

    /// The service lists the issues without their states. One it does not
    /// return keeps its row and has no state to show.
    fn read_issue_states(&mut self, id: &str, issues: Vec<String>, cx: &mut Context<Self>) {
        let (Some(scope), Some(tab)) = (
            ProjectScope::selected(self),
            self.documents.open.get_mut(id),
        ) else {
            return;
        };
        let document = id.to_owned();
        let states = &mut tab.details.states;
        states.extend(issues.into_iter().map(|issue| {
            let document = document.clone();
            let key = issue.clone();
            scope.clone().spawn(
                move |client, _| client.issue(&issue),
                move |this, result, cx| {
                    let tab = this.documents.open.get_mut(&document);
                    let uses = tab.and_then(|tab| tab.details.uses.value.as_mut());
                    if let (Some(uses), Ok(issue)) = (uses, result) {
                        uses.set_state(key, issue.fields.state);
                        cx.notify();
                    }
                },
                cx,
            )
        }));
    }
}
