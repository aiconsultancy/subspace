//! A document's comments in one window: the threads in the order of the text,
//! then the form for a new comment.

mod forms;

use std::collections::HashMap;

use gpui_kit::component::v_flex;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, Context, Entity, EventEmitter, FocusHandle, InteractiveElement as _,
    IntoElement, ParentElement as _, Render, ScrollAnchor, ScrollHandle,
    StatefulInteractiveElement as _, Styled as _, Subscription, TestSupportExt as _, Window, div,
};
use subspace_api_client::documents::{DocumentComment, DocumentPassage};
use subspace_framework::dashboard::{
    Tokens,
    rich::{Mark, Reveal},
};

use super::{
    Place, Slot,
    discussion::Discussion,
    forms::{Form, Mentions},
    placement::{Placement, is_open},
    reading::Reading,
    row,
};
use crate::documents::published::Published;

/// The comment that a link named is not there.
pub(super) struct Missing;

/// What is to come into view, once it is drawn.
#[derive(Clone, PartialEq, Eq)]
enum Goal {
    Comment(String),
    NewComment,
}

pub(crate) struct CommentsPane {
    pub(super) discussion: Entity<Discussion>,
    pub(super) reading: Reading,
    pub(super) placement: Placement,
    pub(super) forms: HashMap<Slot, Form>,
    pub(super) mentions: Mentions,
    /// The comment that the person is asked about before it is deleted.
    pub(super) asking: Option<(String, i64)>,
    /// The root of the thread whose passage stands out in the text.
    active: Option<String>,
    goal: Option<(Goal, ScrollAnchor)>,
    pub(super) focus: FocusHandle,
    /// The inspector's position under its Comments tab.
    pub(super) scroll: ScrollHandle,
    /// The document's own, which the threads share when they follow the text.
    page: ScrollHandle,
    pub(super) reveal: Reveal,
    _discussion: Subscription,
}

impl EventEmitter<Missing> for CommentsPane {}

// qual:allow(coupling, oi) reason: "The pane shows the shared discussion with this window's forms, scroll position and choices."
impl CommentsPane {
    pub(super) fn new(
        discussion: Entity<Discussion>,
        page: ScrollHandle,
        cx: &mut Context<Self>,
    ) -> Self {
        let changes = cx.observe(&discussion, |_, _, cx| cx.notify());
        Self {
            discussion,
            reading: Reading::default(),
            placement: Placement::default(),
            forms: HashMap::new(),
            mentions: Mentions::default(),
            asking: None,
            active: None,
            goal: None,
            focus: cx.focus_handle(),
            scroll: ScrollHandle::new(),
            page,
            reveal: Reveal::default(),
            _discussion: changes,
        }
    }

    /// Takes how the document shows now.
    pub(super) fn follow(
        &mut self,
        reading: Reading,
        content: Option<&Published>,
        cx: &mut Context<Self>,
    ) {
        self.mentions.follow(reading.project.clone(), cx);
        self.reading = reading;
        let discussion = self.discussion.read(cx);
        let threads = discussion.threads.as_deref().map_or(&[][..], Vec::as_slice);
        let new = discussion.drafts.get(&Slot::New);
        let new = new.and_then(|draft| draft.passage.as_ref());
        let text = content.map_or((0, ""), |content| (content.revision(), content.content()));
        self.placement
            .follow(text, (discussion.changes, threads), new);
    }

    pub(super) fn may_write(&self, cx: &App) -> bool {
        self.reading.read_only.is_none() && self.discussion.read(cx).me.is_some()
    }

    /// The passages to mark in the latest text, each with the root of its
    /// thread. Resolved threads have none.
    pub(super) fn marks(&self, cx: &App) -> Vec<(String, Mark)> {
        let threads = self.discussion.read(cx).threads.as_deref();
        let threads = threads.map_or(&[][..], Vec::as_slice);
        let placed = self.placement.threads.iter().filter_map(|placed| {
            let thread = threads
                .get(placed.thread)
                .filter(|thread| is_open(thread))?;
            let root = thread.root.id.clone();
            let mark = Mark {
                passage: placed.quote.as_ref()?.range.clone()?,
                active: self.is_active(&root),
            };
            Some((root, mark))
        });
        placed.collect()
    }

    pub(super) fn is_active(&self, root: &str) -> bool {
        self.active.as_deref() == Some(root)
    }

    fn go_to(&mut self, goal: Goal, cx: &mut Context<Self>) {
        let scroll = if self.reading.in_page {
            &self.page
        } else {
            &self.scroll
        };
        self.goal = Some((goal, ScrollAnchor::for_handle(scroll.clone())));
        cx.notify();
    }

    /// Shows the thread of a mark that was pressed.
    pub(super) fn show_thread(&mut self, root: String, cx: &mut Context<Self>) {
        self.active = Some(root.clone());
        self.go_to(Goal::Comment(root), cx);
    }

    /// Shows the comment that a link names, once the threads are read.
    pub(super) fn show_comment(&mut self, id: String, cx: &mut Context<Self>) {
        self.go_to(Goal::Comment(id), cx);
    }

    /// Scrolls the text to the passage of the thread `root`.
    pub(super) fn show_passage(&mut self, root: &str, cx: &mut Context<Self>) {
        let threads = self.discussion.read(cx).threads.as_deref();
        let thread = threads.and_then(|threads| {
            let mut threads = threads.iter();
            threads.position(|thread| thread.root.id == root)
        });
        let quote = thread.and_then(|thread| self.placement.quote_of(thread));
        if let Some(range) = quote.and_then(|quote| quote.range.clone()) {
            self.reveal.passage(range);
            self.active = Some(root.to_owned());
            cx.notify();
        }
    }

    /// Writes a new comment, on `passage` or on the whole document. What the
    /// person had typed stays, now about that.
    pub(super) fn comment_on(
        &mut self,
        passage: Option<DocumentPassage>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.discussion
            .update(cx, |discussion, cx| discussion.quote(passage, cx));
        self.go_to(Goal::NewComment, cx);
        self.write_in(&Slot::New, window, cx);
    }

    /// Whether a link's comment is there yet. One that is gone is said once.
    fn follow_goal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((goal, anchor)) = self.goal.clone() else {
            return;
        };
        let discussion = self.discussion.read(cx);
        if let Goal::Comment(id) = &goal {
            if discussion.threads.is_none() {
                return;
            }
            let found = discussion.find(id);
            // The thread of a mark stays when its first comment is deleted.
            let there = |comment: &&DocumentComment| {
                comment.deleted_at.is_none() || self.is_active(&comment.id)
            };
            let Some(comment) = found.filter(there) else {
                self.goal = None;
                cx.emit(Missing);
                return;
            };
            let root = comment.parent_comment_id.as_ref().unwrap_or(&comment.id);
            self.active = Some(root.clone());
        }
        cx.on_next_frame(window, move |this, window, cx| {
            if this.goal.as_ref().is_some_and(|(now, _)| *now == goal) {
                anchor.scroll_to(window, cx);
                this.goal = None;
                cx.on_next_frame(window, |_, _, cx| cx.notify());
            }
        });
    }

    fn anchored(&self, goal: &Goal, child: AnyElement) -> AnyElement {
        match &self.goal {
            Some((at, anchor)) if at == goal => div()
                .id("document-comment-target")
                .w_full()
                .min_w_0()
                .anchor_scroll(Some(anchor.clone()))
                .child(child)
                .into_any_element(),
            _ => child,
        }
    }

    pub(super) fn anchored_comment(&self, id: &str, child: AnyElement) -> AnyElement {
        self.anchored(&Goal::Comment(id.to_owned()), child)
    }
}

impl Render for CommentsPane {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.follow_drafts(window, cx);
        self.follow_goal(window, cx);
        let tokens = Tokens::current(cx);
        let threads = row::threads(self, &tokens, cx);
        let status = self.status(&tokens, cx);
        let new_comment = self.new_comment(&tokens, cx);
        let read = self.discussion.read(cx).threads.is_some();
        v_flex()
            .id("document-comments")
            .test_support()
            .track_focus(&self.focus)
            .w_full()
            .min_w_0()
            .gap_3()
            .children(status)
            .children(threads)
            .when(read, |pane| {
                pane.child(self.anchored(&Goal::NewComment, new_comment))
            })
    }
}
