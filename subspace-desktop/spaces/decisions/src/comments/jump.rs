//! A single navigation owns its lookup and scroll handle. Use the existing
//! comments reader for every page so the thread remains usable afterwards.
use gpui_kit::{AppContext as _, Context, ScrollAnchor, Task, Window};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use super::{Comments, Status};
use crate::Decisions;

pub(crate) struct Jump {
    id: String,
    root: Option<String>,
    lookup: Option<Task<()>>,
    remaining: u8,
    anchor: Option<ScrollAnchor>,
}

enum Step {
    Locate,
    Roots,
    Thread(String),
    Replies(String),
    Reveal,
    Wait,
    Missing,
}

impl Jump {
    pub(crate) fn new(id: &str) -> Self {
        Self {
            id: id.into(),
            root: None,
            lookup: None,
            remaining: 4,
            anchor: None,
        }
    }

    fn next(&self, comments: &Comments) -> Step {
        if self.anchor.is_some() || self.lookup.is_some() || comments.status != Status::Ready {
            return Step::Wait;
        }
        if let Some(item) = comments.find(&self.id) {
            return if item.deleted() {
                Step::Missing
            } else {
                Step::Reveal
            };
        }
        let Some(root) = self.root.as_ref() else {
            return Step::Locate;
        };
        if self.remaining == 0 {
            return Step::Missing;
        }
        if !comments.roots.iter().any(|item| item.id == *root) {
            return if comments.next.is_some() {
                Step::Roots
            } else {
                Step::Missing
            };
        }
        match comments.threads.get(root) {
            None => Step::Thread(root.clone()),
            Some(thread) if thread.loading => Step::Wait,
            Some(thread) if thread.open && thread.next.is_some() => Step::Replies(root.clone()),
            _ => Step::Missing,
        }
    }
}

// qual:allow(coupling, oi) reason: "A jump coordinates the existing page, scoped comment reads, reply disclosure and scroll anchor."
impl Decisions {
    pub(crate) fn cancel_comment_jump(&mut self) {
        if let Some(page) = self.page.as_mut() {
            page.jump = None;
        }
    }

    pub(super) fn advance_comment_jump(&mut self, success: bool, cx: &mut Context<Self>) {
        let (Some(page), Some(comments)) = (&mut self.page, &self.comments) else {
            return;
        };
        let Some(jump) = page.jump.as_mut() else {
            return;
        };
        if page.id != comments.decision || !self.showing_page || self.history.snapshot().is_some() {
            page.jump = None;
            return;
        }
        let step = if success {
            jump.next(comments)
        } else {
            Step::Missing
        };
        if matches!(step, Step::Roots | Step::Thread(_) | Step::Replies(_)) {
            jump.remaining -= 1;
        }
        match step {
            Step::Wait => return,
            Step::Missing => {
                page.jump = None;
                cx.emit(DashboardEvent::Toast(Toast::info(
                    "Couldn’t find the comment in this decision.",
                )));
            }
            Step::Locate => self.locate_comment(cx),
            Step::Roots => self.more_comments(cx),
            Step::Thread(root) => self.toggle_thread(&root, cx),
            Step::Replies(root) => self.more_replies(&root, cx),
            Step::Reveal => jump.anchor = Some(ScrollAnchor::for_handle(page.scroll.clone())),
        }
        cx.notify();
    }

    fn locate_comment(&mut self, cx: &mut Context<Self>) {
        let Some(page) = self.page.as_mut() else {
            return;
        };
        let Some(jump) = page.jump.as_mut() else {
            return;
        };
        let decision = page.id.clone();
        let id = jump.id.clone();
        let lookup = self.comment_service.lookup.clone();
        let lease = self.lease.clone();
        let task = cx.background_spawn(async move {
            let item = lookup(&decision, &id, lease.as_ref()).ok()?;
            if item.id != id
                || item.deleted()
                || item.decision_id.as_ref().is_some_and(|d| d != &decision)
            {
                return None;
            }
            Some(item.parent_comment_id.unwrap_or(item.id))
        });
        jump.lookup = Some(cx.spawn(async move |this, cx| {
            let root = task.await;
            _ = this.update(cx, |this, cx| {
                if this.follow_account(cx) {
                    return;
                }
                if let Some(jump) = this.page.as_mut().and_then(|page| page.jump.as_mut()) {
                    let found = root.is_some();
                    jump.lookup = None;
                    jump.root = root;
                    this.advance_comment_jump(found, cx);
                }
            });
        }));
    }

    pub(super) fn comment_anchor(&self, id: &str) -> Option<ScrollAnchor> {
        self.shown_page()?
            .jump
            .as_ref()
            .filter(|jump| jump.id == id)?
            .anchor
            .clone()
    }

    pub(crate) fn scroll_to_comment(&self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(jump) = self
            .shown_page()
            .and_then(|page| page.jump.as_ref())
            .filter(|jump| jump.anchor.is_some())
        else {
            return;
        };
        let id = jump.id.clone();
        cx.on_next_frame(window, move |this, window, cx| {
            if let Some(anchor) = this.comment_anchor(&id) {
                anchor.scroll_to(window, cx);
                this.cancel_comment_jump();
                cx.notify();
            }
        });
    }
}
