//! Reading the open decision's comments: the first page when the page
//! opens or refreshes, further pages on request, and a thread's replies
//! when it opens. A refresh keeps what is shown and every draft.

use std::time::Instant;

use gpui_kit::{AppContext as _, Context, Window};
use subspace_api_client::Error;
use subspace_api_client::mentions::completion::people_read;
use subspace_api_client::model::{DecisionComment, Page};

use super::{Read, Status, merge};
use crate::Decisions;
use crate::load;

// qual:allow(coupling, oi) reason: "Comment reads run in the background and land in the Space's page state under the account they were read for."
impl Decisions {
    /// Keeps the comments with the shown decision: a newly shown decision
    /// gets its drafts, its first read and its project's hints. Called from
    /// render, which has the window the composers need.
    pub(crate) fn prepare_comments(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !crate::author::available() || self.history.snapshot().is_some() {
            return;
        }
        let Some((decision, project)) = self
            .current_detail()
            .map(|detail| (detail.id.clone(), detail.project_id.clone()))
        else {
            return;
        };
        if self
            .comments
            .as_ref()
            .is_some_and(|comments| comments.decision == decision)
        {
            return;
        }
        let read = self.comment_service.people.clone();
        let lease = self.lease.clone();
        let scope = project.clone();
        let source = people_read(move || read(&scope, lease.as_ref()));
        self.mention_people
            .update(cx, |people, cx| people.set_source(&project, source, cx));
        self.open_comments(decision, window, cx);
        self.follow_updates(&project, cx);
        self.read_comments(cx);
    }

    /// Back in the Space, a page whose comments were read over a minute ago
    /// is read again with them.
    pub(crate) fn read_page_if_stale(&mut self, cx: &mut Context<Self>) {
        let stale = self.comments.as_ref().is_some_and(|comments| {
            comments
                .read_at
                .is_some_and(|read_at| read_at.elapsed() >= crate::board::STALE_AFTER)
        });
        if stale && self.shown_page().is_some() {
            self.read_page(cx);
        }
    }

    /// Reads the first page of root comments again, and each open thread.
    pub(crate) fn read_comments(&mut self, cx: &mut Context<Self>) {
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        comments.reads = comments.reads.wrapping_add(1);
        // A later page read for the previous first page no longer fits.
        comments._page = None;
        let number = comments.reads;
        let read = Read::Roots {
            decision: comments.decision.clone(),
            cursor: None,
        };
        let open: Vec<String> = comments
            .threads
            .iter()
            .filter(|(_, thread)| thread.open)
            .map(|(root, _)| root.clone())
            .collect();
        let service = self.comment_service.read.clone();
        let lease = self.lease.clone();
        let task = cx.background_spawn(async move { service(&read, lease.as_ref()) });
        comments._read = Some(cx.spawn(async move |this, cx| {
            let result = task.await;
            _ = this.update(cx, |this, cx| this.land_roots(number, true, result, cx));
        }));
        for root in open {
            self.read_replies(&root, None, cx);
        }
    }

    /// Reads the next page of root comments.
    pub(crate) fn more_comments(&mut self, cx: &mut Context<Self>) {
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        let Some(cursor) = comments.next.clone() else {
            return;
        };
        let number = comments.reads;
        let read = Read::Roots {
            decision: comments.decision.clone(),
            cursor: Some(cursor),
        };
        let service = self.comment_service.read.clone();
        let lease = self.lease.clone();
        let task = cx.background_spawn(async move { service(&read, lease.as_ref()) });
        comments._page = Some(cx.spawn(async move |this, cx| {
            let result = task.await;
            _ = this.update(cx, |this, cx| this.land_roots(number, false, result, cx));
        }));
        cx.notify();
    }

    fn land_roots(
        &mut self,
        number: u64,
        first: bool,
        result: Result<Page<DecisionComment>, Error>,
        cx: &mut Context<Self>,
    ) {
        if self.follow_account(cx) {
            return;
        }
        let Some(comments) = self.comments.as_mut().filter(|c| c.reads == number) else {
            return;
        };
        let success = result.is_ok();
        match result {
            Ok(page) => {
                if first {
                    comments.roots.clear();
                    comments.read_at = Some(Instant::now());
                }
                merge(&mut comments.roots, page.items);
                comments.next = page.next_cursor;
                comments.status = Status::Ready;
            }
            Err(Error::NotFound) if comments.status == Status::Loading => {
                comments.status = Status::Unsupported;
            }
            // Comments already shown stay; only a first read fails.
            Err(error) if comments.status != Status::Ready => {
                comments.status = Status::Failed(load::failure(error).message());
            }
            Err(_) => {}
        }
        self.advance_comment_jump(success, cx);
        cx.notify();
    }

    /// Opens or closes root `root`'s replies. Opening reads them again: the
    /// live refresh skips closed threads, so replies kept from before show
    /// until the read lands in their place.
    pub(crate) fn toggle_thread(&mut self, root: &str, cx: &mut Context<Self>) {
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        let thread = comments.threads.entry(root.to_owned()).or_default();
        thread.open = !thread.open;
        if thread.open && !thread.loading {
            self.read_replies(root, None, cx);
        }
        cx.notify();
    }

    /// Reads the next page of root `root`'s replies.
    pub(crate) fn more_replies(&mut self, root: &str, cx: &mut Context<Self>) {
        let cursor = self
            .comments
            .as_ref()
            .and_then(|comments| comments.threads.get(root)?.next.clone());
        if cursor.is_some() {
            self.read_replies(root, cursor, cx);
        }
    }

    pub(crate) fn read_replies(
        &mut self,
        root: &str,
        cursor: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        let decision = comments.decision.clone();
        let first = cursor.is_none();
        let read = Read::Replies {
            decision: decision.clone(),
            root: root.to_owned(),
            cursor,
        };
        let thread = comments.threads.entry(root.to_owned()).or_default();
        thread.loading = true;
        let service = self.comment_service.read.clone();
        let lease = self.lease.clone();
        let task = cx.background_spawn(async move { service(&read, lease.as_ref()) });
        let root = root.to_owned();
        let key = root.clone();
        let landing = cx.spawn(async move |this, cx| {
            let result = task.await;
            _ = this.update(cx, |this, cx| {
                this.land_replies(&decision, &root, first, result, cx);
            });
        });
        comments._more.insert(key, landing);
        cx.notify();
    }

    fn land_replies(
        &mut self,
        decision: &str,
        root: &str,
        first: bool,
        result: Result<Page<DecisionComment>, Error>,
        cx: &mut Context<Self>,
    ) {
        if self.follow_account(cx) {
            return;
        }
        let Some(comments) = self
            .comments
            .as_mut()
            .filter(|comments| comments.decision == decision)
        else {
            return;
        };
        let thread = comments.threads.entry(root.to_owned()).or_default();
        thread.loading = false;
        let success = result.is_ok();
        match result {
            Ok(page) => {
                if first {
                    thread.items.clear();
                }
                merge(&mut thread.items, page.items);
                thread.next = page.next_cursor;
                thread.failed = false;
            }
            Err(_) => thread.failed = thread.items.is_empty(),
        }
        self.advance_comment_jump(success, cx);
        cx.notify();
    }
}
