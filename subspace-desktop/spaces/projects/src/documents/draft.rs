//! The person's private draft of a document: found when the document opens,
//! and edited in its tab. A closed tab, a refusal or a change of account
//! leaves it where the person can go on with it.

mod clash;
mod editor;
mod keeper;
mod page;
mod view;

#[cfg(test)]
pub(super) use keeper::DIRECTORY;
#[cfg(test)]
mod tests;

pub(crate) use page::render_discard;
pub(super) use page::{offer, type_picker};

use std::sync::Arc;

use gpui_kit::{App, AppContext as _, Context, Entity, Subscription, Window};
use subspace_api_client::{Client, documents::DocumentType};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use self::{
    editor::{DraftEditor, DraftEvent},
    keeper::{DraftResult, Keeper, Opened},
};
use super::{OpenDocument, published::Published};
use crate::{Projects, editor::Editor, navigation::Shown, requests::ProjectScope};

const KEPT: &str = "Your draft is kept. Open the document to go on with it.";

/// The editor of a draft in its document's tab.
pub(super) struct Editing {
    pub(super) editor: Entity<DraftEditor>,
    /// Whether the whole draft is being changed, which holds every move.
    pub(super) locked: bool,
    /// The types the document can have, if the service said.
    types: Vec<DocumentType>,
    _changes: [Subscription; 2],
}

/// Drafts whose last text could not be put on disk before the account went.
/// It is, once the person signs in again and opens the document.
#[derive(Default)]
pub(crate) struct LeftDrafts(Vec<Arc<Keeper>>);

/// Puts what was typed last on disk when the app or its window closes.
pub(crate) fn keep_on_closing(cx: &Context<Projects>) -> [Subscription; 2] {
    [
        cx.on_app_quit(|this, cx| {
            this.leave_drafts(cx);
            async {}
        }),
        cx.on_release(|this, cx| this.leave_drafts(cx)),
    ]
}

impl OpenDocument {
    /// The draft the pane shows. A revision on show covers it.
    pub(super) fn shown_draft(&self) -> Option<&Editing> {
        self.editing.as_ref().filter(|_| self.older.is_none())
    }
}

impl Editing {
    /// Follows an editor that opened in the tab of document `id`.
    fn follow(
        id: &str,
        editor: Entity<DraftEditor>,
        types: Vec<DocumentType>,
        window: &Window,
        cx: &mut Context<Projects>,
    ) -> Self {
        let (document, changed) = (id.to_owned(), id.to_owned());
        let changes = [
            cx.observe(&editor, move |this, editor, cx| {
                let locked = editor.read(cx).locked();
                if let Some(editing) = this.editing_mut(&changed) {
                    editing.locked = locked;
                }
                cx.notify();
            }),
            cx.subscribe_in(
                &editor,
                window,
                move |this, editor, event, window, cx| match event {
                    DraftEvent::Newer(newer) => {
                        if let Some(tab) = this.documents.open.get_mut(&document) {
                            tab.publish(Published::from_record(newer.clone()));
                        }
                        this.follow_text(&document, cx);
                    }
                    // To publish it again finds that out, and ends the draft.
                    DraftEvent::IsRevision => {
                        editor.update(cx, |editor, cx| editor.publish(window, cx));
                    }
                    DraftEvent::Published(revision) => {
                        this.draft_published(&document, *revision, window, cx);
                    }
                    DraftEvent::Discarded(error) => {
                        let discarded = error.clone().map_or(Ok("Draft discarded.".into()), Err);
                        this.draft_ended(&document, discarded, window, cx);
                    }
                },
            ),
        ];
        Self {
            editor,
            locked: false,
            types,
            _changes: changes,
        }
    }
}

// qual:allow(coupling, oi) reason: "The Space binds a draft to its account, project and document tab, and says when it opens and ends."
impl Projects {
    fn editing_mut(&mut self, id: &str) -> Option<&mut Editing> {
        self.documents.open.get_mut(id)?.editing.as_mut()
    }

    /// What opens the draft of a document, off the UI thread.
    fn draft_opening(
        &self,
        id: &str,
    ) -> Option<impl FnOnce(Client, String) -> DraftResult<Opened> + Send + 'static + use<>> {
        let tab = self.documents.open.iter().find(|tab| tab.row.id == id)?;
        let document = tab.record()?.clone();
        let left = self.left_drafts.0.clone();
        Some(move |client: Client, project: String| {
            Keeper::open(&client, &document, &project, &left)
        })
    }

    /// Brings the draft of a document up to date with its published text, or
    /// looks for one the person left. Without an answer none is offered.
    pub(super) fn follow_draft(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(tab) = self.documents.open.get_mut(id) else {
            return;
        };
        if let Some(editing) = &tab.editing {
            if let Some(record) = tab.record() {
                let editor = editing.editor.clone();
                editor.update(cx, |editor, cx| editor.follow_published(record, cx));
            }
            return;
        }
        let (Some(scope), Some(open)) = (ProjectScope::selected(self), self.draft_opening(id))
        else {
            return;
        };
        let document = id.to_owned();
        let found = scope.spawn(
            open,
            move |this, opened, cx| {
                let opened = opened.ok();
                if let Some(tab) = this.documents.open.get_mut(&document) {
                    tab.draft_task = None;
                    if let Some(opened) = &opened {
                        tab.drafted = opened.keeper.draft().is_stored();
                    }
                }
                this.draft_found(opened.as_ref());
                cx.notify();
            },
            cx,
        );
        if let Some(tab) = self.documents.open.get_mut(id) {
            tab.draft_task = Some(found);
        }
    }

    /// Text that was left is in the draft that has opened.
    fn draft_found(&mut self, opened: Option<&Opened>) {
        if let Some(opened) = opened {
            let left = &mut self.left_drafts.0;
            left.retain(|left| !left.same_draft(&opened.keeper));
        }
    }

    /// Opens the editor of the document on show, with the draft the person
    /// has of it or with its published text.
    pub(crate) fn edit_document(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(id) = self.documents.open.active().map(|tab| tab.row.id.clone()) else {
            return;
        };
        let (Some(scope), Some(open)) = (ProjectScope::selected(self), self.draft_opening(&id))
        else {
            return;
        };
        let running = scope.clone();
        let opened = cx.background_spawn(async move {
            running.run_scoped(|client, project| {
                let opened = open(client.clone(), project)?;
                let types = client.all_document_types(false);
                Ok((opened, types.map(|types| types.items).unwrap_or_default()))
            })
        });
        let document = id.clone();
        let opening = cx.spawn_in(window, async move |this, cx| {
            let opened = opened.await;
            _ = this.update_in(cx, |this, window, cx| {
                if !scope.current(this) {
                    return;
                }
                let opened = opened.map(|(opened, types)| {
                    (opened, types.into_iter().map(|row| row.choice).collect())
                });
                this.draft_opened(&document, opened, window, cx);
            });
        });
        if let Some(tab) = self.documents.open.get_mut(&id) {
            tab.draft_task = Some(opening);
        }
        cx.notify();
    }

    /// The editor takes the keyboard, so it opens only while the person still
    /// looks at the document and no dialog is over it. Otherwise the draft
    /// waits to be offered.
    fn draft_opened(
        &mut self,
        id: &str,
        opened: DraftResult<(Opened, Vec<DocumentType>)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let looking = self.active && self.editor.is_none() && self.shows_document(id);
        self.draft_found(opened.as_ref().ok().map(|(opened, _)| opened));
        let Some(tab) = self.documents.open.get_mut(id) else {
            return;
        };
        tab.draft_task = None;
        cx.notify();
        let (opened, types) = match opened {
            Ok(opened) => opened,
            Err(error) => {
                tab.error = Some(error.to_string());
                return;
            }
        };
        if !looking {
            tab.drafted = opened.keeper.draft().is_stored();
            return;
        }
        let editor = cx.new(|cx| DraftEditor::new(opened.keeper, window, cx));
        tab.editing = Some(Editing::follow(id, editor.clone(), types, window, cx));
        tab.show_from_top();
        editor.update(cx, |editor, cx| {
            editor.resume(opened.refusal, window, cx);
            editor.focus(window, cx);
        });
        self.follow_draft(id, cx);
    }

    fn shows_document(&self, id: &str) -> bool {
        matches!(self.shown(), Shown::Document(document) if document.row.id == id)
    }

    /// Shows the draft's text as the revision it became until the document is
    /// read again.
    fn draft_published(
        &mut self,
        id: &str,
        revision: u32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(tab) = self.documents.open.get_mut(id) else {
            return;
        };
        let Some(editing) = &tab.editing else {
            return;
        };
        let draft = &editing.editor.read(cx).draft;
        let said = if revision > draft.base_revision {
            format!("Revision {revision} published.")
        } else {
            format!("Nothing to publish: the text is the same as revision {revision}.")
        };
        if let Some(record) = tab
            .record()
            .filter(|record| record.revision_number < revision)
        {
            let mut record = record.clone();
            record.title.clone_from(&draft.title);
            record.content.clone_from(&draft.content);
            record.revision_number = revision;
            tab.publish(Published::from_record(Box::new(record)));
        }
        self.draft_ended(id, Ok(said), window, cx);
    }

    /// The draft is gone, and its document is read again.
    fn draft_ended(
        &mut self,
        id: &str,
        ended: Result<String, String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(tab) = self.documents.open.get_mut(id) else {
            return;
        };
        tab.leave_draft();
        match ended {
            Ok(said) => cx.emit(DashboardEvent::Toast(Toast::info(said))),
            Err(error) => tab.error = Some(error),
        }
        if self.active && self.shows_document(id) {
            self.focus.focus(window, cx);
        }
        self.read_open_document(cx);
        self.read_section(cx);
    }

    pub(crate) fn publish_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.update_draft(cx, |editor, cx| editor.publish(window, cx));
    }

    /// Asks before it deletes what the person wrote.
    pub(crate) fn confirm_discard(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        self.error = None;
        self.editor = Some(Editor::Discard(focus));
        cx.notify();
    }

    fn discard_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.dismiss_editor(window, cx);
        self.update_draft(cx, |editor, cx| editor.discard(window, cx));
    }

    fn update_draft(
        &mut self,
        cx: &mut Context<Self>,
        change: impl FnOnce(&mut DraftEditor, &mut Context<DraftEditor>),
    ) {
        let tab = self.documents.open.active();
        if let Some(editing) = tab.and_then(OpenDocument::shown_draft) {
            editing.editor.clone().update(cx, change);
        }
    }

    /// Whether the tab of a document can close: not while its draft is being
    /// changed, nor if what was typed cannot be put on disk.
    pub(super) fn may_close(&mut self, id: &str, cx: &mut Context<Self>) -> bool {
        let Some(editing) = self.editing_mut(id) else {
            return true;
        };
        if editing.locked {
            return false;
        }
        let kept = editing.editor.update(cx, DraftEditor::keep_now);
        match kept {
            Some(true) => cx.emit(DashboardEvent::Toast(Toast::info(KEPT))),
            Some(false) => {}
            None => self.show_document(id, cx),
        }
        kept.is_some()
    }

    /// Puts what was typed on disk before the drafts go with their account,
    /// their window or the app.
    pub(crate) fn leave_drafts(&mut self, cx: &App) {
        let resumes = self.resumes.values().map(|resume| &resume.documents);
        let open = resumes.chain([&self.documents.open]);
        let left = open
            .flat_map(|open| open.iter())
            .filter_map(|tab| tab.editing.as_ref())
            .map(|editing| editing.editor.read(cx).keeper.clone())
            .filter(|keeper| keeper.keep_now().is_err());
        self.left_drafts.0.extend(left);
    }
}
