//! The editor of one private draft. It keeps what is typed on this computer,
//! delivers it, and asks when it meets other text. It works on while another
//! project or Space shows, and leaves a draft that is yet to be delivered to
//! the background when it goes.

mod actions;

use std::{sync::Arc, time::Duration};

use chrono::{DateTime, Local};
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::{
    AppContext as _, ClipboardItem, Context, Entity, EventEmitter, Subscription, Task, Window,
};
use subspace_api_client::documents::{
    CoreDocument, DocumentDraft, DocumentDraftLocation, DocumentWriteError, DraftText,
};
use subspace_framework::dashboard::markdown_editor::{MarkdownEditor, MarkdownEditorEvent};

use super::{
    clash::{Clash, Other},
    keeper::{DraftResult, Keeper},
};

/// How long typing rests before the draft is delivered. Nothing is sent while
/// it goes on.
const SETTLE: Duration = Duration::from_secs(1);
/// How long to wait before trying again.
const RETRY: Duration = Duration::from_secs(10);

const ARCHIVED: &str = "This document is archived. Your draft is kept.";

pub(in crate::documents) struct DraftEditor {
    pub(super) keeper: Arc<Keeper>,
    /// The draft as the keeper last returned it. A copy, because a write holds
    /// the keeper's own, and the person would wait for the disk to draw it.
    pub(super) draft: DocumentDraft,
    pub(super) title: Entity<InputState>,
    pub(super) content: Entity<MarkdownEditor>,
    /// Other text the person has to choose about first.
    pub(super) clash: Option<Clash>,
    /// What went wrong last. It stays until the person types or tries something
    /// else, whatever a delivery brings meanwhile.
    pub(super) error: Option<String>,
    kept_at: Option<DateTime<Local>>,
    /// Whether the last delivery did not get through.
    undelivered: bool,
    /// What is being done with the draft as a whole, which locks the editor.
    action: Option<Task<()>>,
    /// Delivers the draft while the editor is open. What an earlier editor left
    /// to the background may still be at the same text. They take turns, and a
    /// change ends it.
    delivery: Option<Task<()>>,
    _typed: [Subscription; 2],
    _gone: Subscription,
}

/// What the Space has to follow.
pub(in crate::documents) enum DraftEvent {
    /// The service has this newer document.
    Newer(Box<CoreDocument>),
    /// This newer revision has the draft's own title and text.
    SameText(Box<CoreDocument>),
    /// The draft is published as this revision, or was no different from it.
    Published(u32),
    /// The draft is gone from this computer, with what went wrong elsewhere.
    Discarded(Option<String>),
}

impl EventEmitter<DraftEvent> for DraftEditor {}

impl DraftEditor {
    pub(super) fn new(keeper: Arc<Keeper>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let draft = keeper.draft();
        let title = crate::editor::input(&draft.title, "Title", window, cx);
        let text = draft.content.clone();
        let content = cx.new(|cx| MarkdownEditor::new(text, "Write the document", window, cx));
        let typed = [
            cx.subscribe_in(&title, window, |this, _, event, window, cx| {
                if matches!(event, InputEvent::Change) {
                    this.typed(window, cx);
                }
            }),
            cx.subscribe_in(&content, window, |this, _, event, window, cx| {
                if matches!(event, MarkdownEditorEvent::Changed) {
                    this.typed(window, cx);
                }
            }),
        ];
        Self {
            keeper,
            draft,
            title,
            content,
            clash: None,
            error: None,
            kept_at: None,
            undelivered: false,
            action: None,
            delivery: None,
            _typed: typed,
            _gone: cx.on_release(|this, cx| {
                let keeper = this.keeper.clone();
                cx.background_spawn(async move { keeper.leave() }).detach();
            }),
        }
    }

    /// Takes the keyboard, and asks the service what it has of the draft. That
    /// can be newer text from another device, or a reason against this one.
    pub(super) fn begin(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.content
            .update(cx, |content, cx| content.focus(window, cx));
        self.deliver_after(Duration::ZERO, window, cx);
    }

    /// Puts what was typed on disk before the editor closes, and says whether
    /// there is a draft to come back to. `None` if that failed.
    pub(super) fn keep_now(&mut self, cx: &mut Context<Self>) -> Option<bool> {
        self.error = match self.keeper.keep_now() {
            Ok(draft) => {
                self.draft = draft;
                None
            }
            Err(error) => Some(format!("{error} Copy your text before you close it.")),
        };
        cx.notify();
        self.error.is_none().then(|| self.draft.is_stored())
    }

    pub(super) fn locked(&self) -> bool {
        self.action.is_some()
    }

    /// Whether there is something to publish and nothing to choose first.
    pub(super) fn can_publish(&self) -> bool {
        self.draft.is_stored() && self.clash.is_none() && !self.locked()
    }

    /// Where the draft is, for the status bar.
    pub(super) fn status(&self) -> Option<String> {
        if !self.draft.is_stored() {
            return None;
        }
        let place = match self.draft.location() {
            DocumentDraftLocation::Server => "Draft saved privately",
            DocumentDraftLocation::Pending if !self.undelivered => {
                return Some("Saving draft…".into());
            }
            DocumentDraftLocation::Pending | DocumentDraftLocation::Device => {
                "Draft kept on this computer only"
            }
        };
        Some(match self.kept_at {
            Some(at) => format!("{place}, {}", at.format("%H:%M")),
            None => place.into(),
        })
    }

    pub(in crate::documents) fn matches_snapshot(
        &self,
        title: &str,
        content: &str,
        cx: &gpui_kit::App,
    ) -> bool {
        self.title.read(cx).value().trim() == title
            && self.content.read(cx).value(cx).as_ref() == content
    }

    pub(in crate::documents) fn text(&self, cx: &gpui_kit::App) -> DraftText {
        DraftText {
            title: self.title.read(cx).value().to_string(),
            content: self.content.read(cx).value(cx).to_string(),
        }
    }

    /// Shows the draft's text in place of what the editor has. A newer revision
    /// is compared with that from here on, if it is still newer.
    fn show(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let DraftText { title, content } = self.draft.text();
        self.title
            .update(cx, |input, cx| input.set_value(title, window, cx));
        self.content
            .update(cx, |editor, cx| editor.set_value(content, window, cx));
        let clash = self.clash.take();
        if let Some(Other::Revision(current)) = clash.as_ref().map(|clash| &*clash.other) {
            self.follow_published(current, cx);
        }
        cx.notify();
    }

    fn typed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.keeper.typed(self.text(cx)) {
            return;
        }
        let keeper = self.keeper.clone();
        let kept = cx.background_spawn(async move { keeper.keep() });
        // Not held here, as the write has to end although the editor closes.
        cx.spawn_in(window, async move |this, cx| {
            let kept = kept.await;
            _ = this.update_in(cx, |this, window, cx| this.kept(kept, window, cx));
        })
        .detach();
    }

    pub(super) fn kept(
        &mut self,
        kept: DraftResult<DocumentDraft>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // What is done with the whole draft takes this text along, and says how that went.
        if self.locked() {
            return;
        }
        self.draft = match kept {
            Ok(draft) => draft,
            Err(error) => return self.refused(error, window, cx),
        };
        self.kept_at = Some(Local::now());
        self.error = None;
        self.deliver(window, cx);
        cx.notify();
    }

    /// Has the draft delivered once typing rests, and again until it is.
    fn deliver(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.draft.location() == DocumentDraftLocation::Pending {
            self.deliver_after(SETTLE, window, cx);
        } else {
            self.delivery = None;
        }
    }

    fn deliver_after(&mut self, mut pause: Duration, window: &mut Window, cx: &mut Context<Self>) {
        let keeper = self.keeper.clone();
        self.delivery = Some(cx.spawn_in(window, async move |this, cx| {
            loop {
                cx.background_executor().timer(pause).await;
                let keeper = keeper.clone();
                let sent = cx.background_spawn(async move { keeper.deliver() }).await;
                let waits = this.update_in(cx, |this, window, cx| this.delivered(sent, window, cx));
                if !waits.unwrap_or_default() {
                    break;
                }
                pause = RETRY;
            }
        }));
    }

    /// Whether the draft still waits to be delivered.
    pub(super) fn delivered(
        &mut self,
        sent: DraftResult<()>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let followed = match sent.and_then(|()| self.keeper.follow()) {
            Ok(Some(followed)) => followed,
            // The answer to the write that is running has it delivered.
            Ok(None) => return false,
            Err(error) => {
                self.undelivered = true;
                self.refused(error, window, cx);
                return false;
            }
        };
        self.draft = followed.draft;
        self.undelivered = self.draft.location() == DocumentDraftLocation::Pending;
        if followed.other {
            self.show(window, cx);
        }
        cx.notify();
        self.undelivered
    }

    /// Asks about a published document that is newer than the draft's base.
    /// A choice between two drafts comes before that.
    pub(super) fn follow_published(&mut self, current: &CoreDocument, cx: &mut Context<Self>) {
        let archived = current.archived_at.is_some();
        if !archived && self.error.as_deref() == Some(ARCHIVED) {
            self.error = None;
        }
        let asked = match self.clash.as_ref().map(|clash| &*clash.other) {
            Some(Other::Draft(_)) => return,
            Some(Other::Revision(asked)) => asked.revision_number,
            None => self.draft.base_revision,
        };
        if current.revision_number <= asked || self.locked() {
            return;
        }
        if (&self.draft.title, &self.draft.content) != (&current.title, &current.content) {
            self.ask(Other::Revision(Box::new(current.clone())), cx);
        } else if !archived {
            cx.emit(DraftEvent::SameText(Box::new(current.clone())));
        }
    }

    fn ask(&mut self, other: Other, cx: &mut Context<Self>) {
        self.clash = Some(Clash::new(other, self.text(cx), cx));
        cx.notify();
    }

    fn refused(&mut self, error: DocumentWriteError, window: &mut Window, cx: &mut Context<Self>) {
        match error {
            DocumentWriteError::Conflict { current } => {
                self.follow_published(&current, cx);
                cx.emit(DraftEvent::Newer(current));
            }
            DocumentWriteError::Archived { current } => {
                self.error = Some(ARCHIVED.into());
                cx.emit(DraftEvent::Newer(current));
            }
            DocumentWriteError::OtherDraft { draft } => self.ask(Other::Draft(draft), cx),
            DocumentWriteError::DraftChanged => self.take_over(window, cx),
            error => self.error = Some(error.to_string()),
        }
        cx.notify();
    }

    /// Another window has stored newer text, which shows from here on.
    fn take_over(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.draft = match self.keeper.take_over() {
            Ok(draft) => draft,
            Err(error) => {
                self.error = Some(error.to_string());
                return;
            }
        };
        self.show(window, cx);
        self.deliver(window, cx);
    }

    pub(super) fn copy_set_aside(&self, cx: &mut Context<Self>) {
        if let Some(text) = self.draft.set_aside.last() {
            cx.write_to_clipboard(ClipboardItem::new_string(text.content.clone()));
        }
    }
}
