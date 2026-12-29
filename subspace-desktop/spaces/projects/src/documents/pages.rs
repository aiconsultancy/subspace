//! The project's documents as a tree: child pages under their parent, in the
//! order people chose. Each branch is read once its parent is open.

mod keys;
mod listing;
mod menu;
mod place;
mod view;

use std::collections::{HashMap, HashSet};

use gpui_kit::{App, Context, FocusHandle, Task, Window};
use subspace_api_client::{
    Client, Error, collect_pages,
    documents::{DocumentHomeKind, DocumentHomeRef, DocumentPage, ProjectDocument},
};

use listing::extend_list;
pub(super) use listing::read;
pub(crate) use place::{Move, render as render_move};
pub(super) use view::render;

use super::Documents;
use subspace_framework::dashboard::{Dashboard as _, refresh};

use crate::{
    PAGES_WATCH, Projects,
    requests::{ProjectScope, transient_read},
};

/// How many levels a page tree has at most.
pub(super) const LEVELS: usize = 5;

/// The pages that were read, by the page they are under; `None` for the top.
pub(super) type Branches = HashMap<Option<String>, Vec<DocumentPage>>;

#[derive(Default)]
pub(super) struct Pages {
    /// `None` until a read has brought them, and from a service that has no
    /// nested pages.
    branches: Option<Branches>,
    /// The read of a branch that was just opened, or the one of every minute.
    task: Option<Task<()>>,
    /// Why the pages under an open page do not show.
    error: Option<String>,
    /// The keyboard's place on each page.
    focus: HashMap<String, FocusHandle>,
}

/// A page in the tree, with the pages beside it.
#[derive(Clone)]
struct Placed {
    page: DocumentPage,
    /// 1 at the top.
    level: usize,
    before: Option<String>,
    after: Option<String>,
}

enum Line {
    Page(Box<Placed>),
    /// Stands for the pages under an open page until they are read.
    Unread {
        level: usize,
    },
}

impl Pages {
    pub(super) fn served(&self) -> bool {
        self.branches.is_some()
    }

    /// Takes what a read of the tree brought, or `None` from a service that
    /// has no nested pages.
    pub(super) fn show(&mut self, branches: Option<Branches>, cx: &App) {
        let pages = branches.iter().flat_map(HashMap::values).flatten();
        let focus = pages.map(|page| {
            let kept = self.focus.remove(&page.id);
            (page.id.clone(), kept.unwrap_or_else(|| cx.focus_handle()))
        });
        self.focus = focus.collect();
        self.task = None;
        self.branches = branches;
        self.error = None;
    }

    /// Drops a read that is running, which may bring what there was before.
    pub(super) fn stop(&mut self) {
        self.task = None;
    }

    /// Forgets the pages under one that closes. They are read when it opens.
    fn forget_under(&mut self, id: &str) {
        let branch = self.branches.as_mut();
        let pages = branch.and_then(|branches| branches.remove(&Some(id.to_owned())));
        for page in pages.into_iter().flatten() {
            self.forget_under(&page.id);
        }
    }

    /// The tree as it shows, from the top down.
    fn lines(&self, open: &HashSet<String>) -> Vec<Line> {
        let branches = self.branches.iter();
        let lines =
            branches.flat_map(|branches| lines(branches, None, &|page| is_open(page, open)));
        lines.collect()
    }

    fn misses_a_branch(&self, open: &HashSet<String>) -> bool {
        let lines = self.lines(open);
        lines.iter().any(|line| matches!(line, Line::Unread { .. }))
    }
}

/// The pages under `parent`, each followed by its own if it `opens`.
fn lines(
    branches: &Branches,
    parent: Option<&str>,
    opens: &dyn Fn(&DocumentPage) -> bool,
) -> Vec<Line> {
    let mut lines = Vec::new();
    let mut pending = vec![(parent, 1, 0usize)];
    while let Some((parent, level, at)) = pending.pop() {
        let Some(pages) = branches.get(&parent.map(str::to_owned)) else {
            lines.push(Line::Unread { level });
            continue;
        };
        let Some(page) = pages.get(at) else { continue };
        let id = |page: &DocumentPage| page.id.clone();
        let after = pages.get(at + 1).map(id);
        if after.is_some() {
            pending.push((parent, level, at + 1));
        }
        lines.push(Line::Page(Box::new(Placed {
            page: page.clone(),
            level,
            before: at.checked_sub(1).and_then(|i| pages.get(i)).map(id),
            after,
        })));
        // A move between reads can leave a page below itself.
        if opens(page) && level < LEVELS {
            pending.push((Some(page.id.as_str()), level + 1, 0));
        }
    }
    lines
}

fn is_open(page: &DocumentPage, open: &HashSet<String>) -> bool {
    page.child_count > 0 && open.contains(&page.id)
}

/// The top of the project's tree and what is under each page that `opens`.
/// What is `known` is not read again.
fn read_branches(
    client: &Client,
    project: &str,
    mut known: Branches,
    opens: impl Fn(&DocumentPage) -> bool,
) -> Result<Branches, Error> {
    let mut branches = Branches::new();
    let mut unread = vec![None];
    while let Some(parent) = unread.pop() {
        if branches.contains_key(&parent) {
            continue;
        }
        let pages = match known.remove(&parent) {
            Some(pages) => pages,
            None => collect_pages(|page| {
                client.document_pages(DocumentHomeRef::Project(project), parent.as_deref(), page)
            })?,
        };
        let below = pages.iter().filter(|page| opens(page));
        unread.extend(below.map(|page| Some(page.id.clone())));
        branches.insert(parent, pages);
    }
    Ok(branches)
}

/// Whether the project's tree leaves out a document that is linked to it: one
/// that is archived, or that lives elsewhere.
fn is_outside(document: &ProjectDocument, project: &str) -> bool {
    let at_home = document
        .home
        .as_ref()
        .is_some_and(|home| home.kind == DocumentHomeKind::Project && home.id == project);
    document.archived_at.is_some() || !at_home
}

impl Documents {
    /// Whether the tree stands in for the flat list, which a search keeps.
    pub(super) fn shows_tree(&self) -> bool {
        self.pages.served() && self.title.is_empty() && !self.issues && !self.choosing
    }
}

// qual:allow(coupling, oi) reason: "The Space binds the tree's reads to its account and project, and keeps which pages are open."
impl Projects {
    /// Shows or hides the pages under `id`.
    fn fold_page(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.open_pages.remove(id) {
            self.documents.pages.forget_under(id);
        } else {
            self.open_pages.insert(id.to_owned());
            self.read_open_branches(cx);
        }
        cx.notify();
    }

    /// Puts the keyboard on the page that shows at `row`, if there is one.
    fn focus_page(&self, row: usize, window: &mut Window, cx: &mut Context<Self>) {
        let mut lines = self.documents.pages.lines(&self.open_pages).into_iter();
        if let Some(Line::Page(placed)) = lines.nth(row)
            && let Some(focus) = self.documents.pages.focus.get(&placed.page.id)
        {
            focus.focus(window, cx);
        }
    }

    /// Reads the open branches that no read has brought. While the whole list
    /// is being read this waits for it.
    pub(super) fn read_open_branches(&mut self, cx: &mut Context<Self>) {
        let pages = &self.documents.pages;
        if self.documents.busy() || !pages.misses_a_branch(&self.open_pages) {
            return;
        }
        let known = pages.branches.clone().unwrap_or_default();
        let open = self.open_pages.clone();
        self.read_tree(
            move |client, project| {
                read_branches(client, project, known, |page| is_open(page, &open))
            },
            |this, result, cx| match result {
                Ok(branches) => this.documents.pages.show(Some(branches), cx),
                Err(error) => this.documents.pages.error = Some(error.to_string()),
            },
            cx,
        );
    }

    /// Reads the pages again every minute while the window is in front, as the
    /// service does not say that somebody else has changed them.
    pub(crate) fn watch_pages(window: &Window, cx: &Context<Self>) -> Task<()> {
        cx.spawn_in(window, async |this, cx| {
            loop {
                cx.background_executor().timer(PAGES_WATCH).await;
                let watched = this.update_in(cx, |this, window, cx| {
                    let seen = this.active && window.is_window_active();
                    if seen && refresh::enabled(Self::ID, cx) {
                        this.read_favourites(cx);
                        if this.documents.form.is_some() && !this.documents.busy() {
                            this.check_templates(cx);
                        } else if !this.editing_held() {
                            this.refresh_pages(cx);
                        }
                    }
                });
                if watched.is_err() {
                    break;
                }
            }
        })
    }

    /// Reads the list again for changes made elsewhere, without a word if the
    /// service does not answer.
    pub(super) fn refresh_pages(&mut self, cx: &mut Context<Self>) {
        let docs = &self.documents;
        if let Some(tab) = docs.open.active() {
            if !docs.reading() && tab.older.is_none() {
                if tab.editing().is_some() {
                    // Feedback can change while the author keeps typing.
                    self.read_review(&tab.row.id.clone(), cx);
                } else {
                    self.read_open_document(cx);
                }
            }
            return;
        }
        if self.shows_documents_list() && docs.pages.served() && !docs.issues && !docs.choosing {
            self.refresh_listing(cx);
        }
    }

    fn refresh_listing(&mut self, cx: &mut Context<Self>) {
        let docs = &self.documents;
        let reading = docs.busy() || docs.pages.task.is_some();
        if reading {
            return;
        }
        let open = self.open_pages.clone();
        let title = docs.title.clone();
        let count = docs.list.as_ref().map_or(0, |list| list.items.len());
        self.read_tree(
            move |client, project| {
                if title.is_empty() {
                    return read(client, project, &open);
                }
                let mut list = client.search_project_documents(project, false, None, &title)?;
                extend_list(client, project, &title, &mut list, count)?;
                Ok((list, None))
            },
            |this, result, cx| match result {
                Ok((list, branches)) => {
                    this.documents.list = Some(list);
                    if this.documents.title.is_empty() {
                        this.documents.pages.show(branches, cx);
                    }
                }
                Err(error) if transient_read(error) => {}
                Err(error) => this.documents.failed_page(false, error),
            },
            cx,
        );
    }

    /// A read beside the list, which stays as it is until the reply.
    fn read_tree<T: Send + 'static>(
        &mut self,
        read: impl FnOnce(&Client, &str) -> Result<T, Error> + Send + 'static,
        done: impl FnOnce(&mut Self, Result<T, Error>, &App) + 'static,
        cx: &mut Context<Self>,
    ) {
        let Some(scope) = ProjectScope::selected(self) else {
            return;
        };
        self.documents.pages.error = None;
        self.documents.pages.task = Some(scope.spawn(
            move |client, project| read(&client, &project),
            move |this, result, cx| {
                this.documents.pages.task = None;
                let read = result.is_ok();
                done(this, result, cx);
                if read {
                    this.read_open_branches(cx);
                }
                cx.notify();
            },
            cx,
        ));
        cx.notify();
    }
}

#[cfg(test)]
pub(crate) mod tests;
