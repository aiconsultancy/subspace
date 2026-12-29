//! The comments of the Space's open documents: when they are read, where they
//! show, and how the text and its threads lead to each other.

use std::ops::Range;

use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, App, AppContext as _, Context, Entity, IntoElement as _, ParentElement as _,
    ScrollHandle, Styled as _, Subscription, WeakEntity, Window, div,
};
use subspace_api_client::documents::{DocumentPassage, PassageError};
use subspace_framework::dashboard::{
    DashboardEvent, Toast,
    action::{Intent, action_button},
    rich::Passages,
    workspace::{Inspector, InspectorTab, section},
};
use subspace_framework::lucide::IconName;

use super::{
    discussion::{Discussion, Wrote},
    discussions::Discussions,
    pane::{CommentsPane, Missing},
};
use crate::{Projects, documents::OpenDocument};

pub(crate) fn can_follow(document: &OpenDocument, cx: &App) -> Option<bool> {
    let pane = shown(document, cx)?.read(cx);
    Some(!matches!(
        pane.reading.read_only,
        Some(super::reading::ReadOnly::Archived(_))
    ))
}

/// What the inspector shows of an open document.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum InspectorPage {
    #[default]
    Comments,
    Details,
}

/// The comments of a document that has a tab.
pub(in crate::documents) struct OpenComments {
    pub(super) pane: Entity<CommentsPane>,
    _changes: [Subscription; 4],
}

impl OpenComments {
    fn new(id: &str, page: ScrollHandle, cx: &mut Context<Projects>) -> Self {
        let discussions = Discussions::shared(cx);
        let discussion = discussions.update(cx, |discussions, cx| discussions.open(id, cx));
        let pane = cx.new(|cx| CommentsPane::new(discussion.clone(), page, cx));
        let document = id.to_owned();
        let changes = [
            cx.observe(&discussion, |_, _, cx| cx.notify()),
            cx.observe(&pane, |_, _, cx| cx.notify()),
            // A comment follows the document, and a refusal says that something
            // else changed. Its comments are read with it.
            cx.subscribe(&discussion, move |this, _, _: &Wrote, cx| {
                this.reread_document(document.clone(), None, cx);
            }),
            cx.subscribe(&pane, |_, _, _: &Missing, cx| {
                cx.emit(DashboardEvent::Toast(Toast::info(
                    "Couldn’t find the comment in this document.",
                )));
            }),
        ];
        Self {
            pane,
            _changes: changes,
        }
    }
}

/// The comments of `document`, once the service has said that it has them.
fn shown<'a>(document: &'a OpenDocument, cx: &App) -> Option<&'a Entity<CommentsPane>> {
    let pane = &document.comments.as_ref()?.pane;
    let discussion = pane.read(cx).discussion.read(cx);
    (discussion.shows() || discussion.read.is_some() && Discussions::served(cx)).then_some(pane)
}

// qual:allow(coupling, oi) reason: "The Space reads an open document's comments with it and shows them in its inspector or its page."
impl Projects {
    /// Reads the comments of the open document `id`, which a reply or a refusal
    /// may have changed. Only the shared documents have any.
    pub(in crate::documents) fn read_comments(&mut self, id: &str, cx: &mut Context<Self>) {
        let (Some(project), Some(document)) =
            (self.selected.clone(), self.documents.open.get_mut(id))
        else {
            return;
        };
        if document.record().is_none() {
            document.comments = None;
            return;
        }
        let page = document.scroll.clone();
        let comments = document
            .comments
            .get_or_insert_with(|| OpenComments::new(id, page, cx));
        let discussion = comments.pane.read(cx).discussion.clone();
        discussion.update(cx, Discussion::read);
        Discussions::shared(cx).update(cx, |discussions, cx| {
            discussions.follow_updates(&project, cx);
        });
    }

    /// Tells the comments how their document shows, before both are drawn.
    pub(crate) fn follow_comments(&mut self, cx: &mut Context<Self>) {
        let goal = self.documents.open.active_mut().and_then(|document| {
            let discussion = document
                .comments
                .as_ref()?
                .pane
                .read(cx)
                .discussion
                .read(cx);
            if document.task.is_some() || discussion.read.is_some() || discussion.error.is_some() {
                return None;
            }
            document.linked_comment.take()
        });
        let Some(document) = self.documents.open.active() else {
            return;
        };
        if let Some(comments) = &document.comments {
            let reading = self.reading(document, !self.shown_docks(cx).inspector, cx);
            comments.pane.update(cx, |pane, cx| {
                pane.follow(reading, document.content.as_ref(), cx);
                if let Some(comment) = goal {
                    pane.show_comment(comment, cx);
                }
            });
        }
    }

    fn show_thread(&mut self, root: String, cx: &mut Context<Self>) {
        self.documents.inspector = InspectorPage::Comments;
        if let Some(pane) = self.active_comments() {
            pane.update(cx, |pane, cx| pane.show_thread(root, cx));
        }
        cx.notify();
    }

    fn active_comments(&self) -> Option<Entity<CommentsPane>> {
        let comments = self.documents.open.active()?.comments.as_ref()?;
        Some(comments.pane.clone())
    }

    fn comment_on(
        &mut self,
        passage: Option<DocumentPassage>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.documents.inspector = InspectorPage::Comments;
        gpui_kit::base::TextSelection::clear(window, cx);
        if let Some(pane) = self.active_comments() {
            pane.update(cx, |pane, cx| pane.comment_on(passage, window, cx));
        }
        cx.notify();
    }

    /// Quotes `range` of the text on show, or says why it can't be.
    fn quote(&self, range: Option<Range<usize>>) -> Result<DocumentPassage, PassageError> {
        let document = self.documents.open.active();
        let content = document.and_then(|document| document.content.as_ref());
        let (content, range) = content.zip(range).ok_or(PassageError::Unplaced)?;
        DocumentPassage::select(content.revision(), content.content(), range)
    }
}

/// `inspector` with its two tabs, while the document has comments.
pub(crate) fn inspector_tabs(
    this: &Projects,
    document: &OpenDocument,
    inspector: Inspector,
    cx: &Context<Projects>,
) -> Inspector {
    let Some(pane) = shown(document, cx) else {
        return inspector;
    };
    let comments = InspectorTab::new("Comments");
    let comments = match pane.read(cx).discussion.read(cx).count() {
        0 => comments,
        count => comments.count(count.to_string()),
    };
    let owner = cx.weak_entity();
    inspector.tabs(
        [comments, InspectorTab::new("Details")],
        this.documents.inspector as usize,
        move |index, _, _, cx| {
            _ = owner.update(cx, |this, cx| {
                this.documents.inspector = match index {
                    0 => InspectorPage::Comments,
                    _ => InspectorPage::Details,
                };
                cx.notify();
            });
        },
    )
}

/// The comments and their scroll position, while the inspector shows them.
pub(crate) fn in_inspector<'a>(
    this: &Projects,
    document: &'a OpenDocument,
    cx: &'a App,
) -> Option<(&'a Entity<CommentsPane>, &'a ScrollHandle)> {
    let pane = shown(document, cx)?;
    let chosen = this.documents.inspector == InspectorPage::Comments;
    chosen.then(|| (pane, &pane.read(cx).scroll))
}

/// The comments under the text, for a pane without the inspector.
pub(in crate::documents) fn in_page(document: &OpenDocument, cx: &App) -> Option<AnyElement> {
    let pane = shown(document, cx)?;
    Some(
        section("Comments", cx)
            .child(pane.clone())
            .into_any_element(),
    )
}

/// What the latest text does with its passages: marks those of the open
/// threads, and offers a comment on what is selected.
pub(in crate::documents) fn passages(
    document: &OpenDocument,
    cx: &Context<Projects>,
) -> Option<Passages> {
    let pane = shown(document, cx)?.read(cx);
    let (roots, marks): (Vec<_>, _) = pane.marks(cx).into_iter().unzip();
    let owner = cx.weak_entity();
    let passages = Passages::default()
        .reveal(&pane.reveal)
        .marks(marks, move |index, _, cx| {
            _ = owner.update(cx, |this, cx| this.show_thread(roots[index].clone(), cx));
        });
    if !pane.may_write(cx) {
        return Some(passages);
    }
    let owner = cx.weak_entity();
    Some(passages.offer(move |range, _, cx| offer(&owner, range, cx)))
}

/// Comment on the passage, or why it can't be quoted and Comment on the
/// document.
fn offer(owner: &WeakEntity<Projects>, range: Option<Range<usize>>, cx: &App) -> AnyElement {
    let passage = match owner.upgrade() {
        Some(this) => this.read(cx).quote(range),
        None => Err(PassageError::Unplaced),
    };
    let button = |passage: Option<DocumentPassage>, label| {
        let owner = owner.clone();
        action_button(
            "document-comment-offer",
            Intent::Primary,
            Some(IconName::MessageSquare),
            label,
        )
        .on_click(move |_, window, cx| {
            _ = owner.update(cx, |this, cx| this.comment_on(passage.clone(), window, cx));
        })
    };
    match passage {
        Ok(passage) => button(Some(passage), "Comment").into_any_element(),
        Err(reason) => v_flex()
            .items_start()
            .gap_2()
            .child(div().child(reason.to_string()))
            .child(button(None, "Comment on the document"))
            .into_any_element(),
    }
}
