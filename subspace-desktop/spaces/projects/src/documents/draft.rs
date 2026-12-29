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
pub(super) use page::{home_notice, offer, type_picker};

use std::sync::Arc;

use gpui_kit::{App, AppContext as _, Context, Entity, Subscription, Task, Window};
use subspace_api_client::{
    Client, Error,
    documents::{DocumentHomeKind, DocumentType},
};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use self::{
    editor::{DraftEditor, DraftEvent},
    keeper::{DraftResult, Keeper},
};
use super::{OpenDocument, OpenDocuments};
use crate::{Projects, editor::Editor, navigation::Shown, requests::ProjectScope};

const KEPT: &str = "Your draft is kept. Open the document to go on with it.";

/// The person's draft of the document in a tab.
#[derive(Default)]
pub(super) enum Draft {
    /// None, as far as this computer and the service have said.
    #[default]
    None,
    /// One they left, to go on with, also without a connection.
    Left(Arc<Keeper>),
    /// The editor is on its way.
    Opening { _task: Task<()> },
    /// Nothing but its own end or the closing of the tab takes it away.
    Open(Editing),
}

/// The editor of a draft in its document's tab.
pub(super) struct Editing {
    pub(super) editor: Entity<DraftEditor>,
    /// The destination the author saw when they opened or confirmed the draft.
    home: Option<(DocumentHomeKind, String)>,
    /// Whether something is done with the whole draft, which holds every move.
    pub(super) locked: bool,
    /// The types the document can have, once the service has said.
    types: Vec<DocumentType>,
    types_read: Option<Task<()>>,
    _changes: [Subscription; 2],
}

/// Drafts whose last text could not be put on disk before the account went.
/// It is, once the person signs in again and opens the document.
#[derive(Default)]
pub(crate) struct UnkeptDrafts(Vec<Arc<Keeper>>);

/// Puts what was typed last on disk when the app or its window closes.
pub(crate) fn keep_on_closing(cx: &Context<Projects>) -> [Subscription; 2] {
    [
        cx.on_app_quit(|this, cx| {
            this.keep_typed_text(cx);
            async {}
        }),
        cx.on_release(|this, cx| this.keep_typed_text(cx)),
    ]
}

impl Draft {
    /// One that is ready, if there is text of the person's in it.
    fn found(keeper: Arc<Keeper>) -> Self {
        if keeper.draft().is_stored() {
            Self::Left(keeper)
        } else {
            Self::None
        }
    }

    /// Without its project, an editor on its way would never arrive.
    pub(super) fn stop_opening(&mut self) {
        if let Self::Opening { .. } = self {
            *self = Self::None;
        }
    }
}

impl OpenDocument {
    fn destination(&self) -> Option<(DocumentHomeKind, String)> {
        let home = self.record()?.home.as_ref()?;
        Some((home.kind.clone(), home.id.clone()))
    }

    pub(super) fn draft_moved(&self) -> bool {
        self.editing()
            .is_some_and(|editing| editing.home != self.destination())
    }

    pub(super) fn editing(&self) -> Option<&Editing> {
        match &self.draft {
            Draft::Open(editing) => Some(editing),
            _ => None,
        }
    }

    /// The draft the pane shows. A revision on show covers it.
    pub(super) fn shown_draft(&self) -> Option<&Editing> {
        self.editing().filter(|_| self.older.is_none())
    }
}

impl Editing {
    /// Follows an editor that opened in the tab of document `id`.
    fn follow(
        id: &str,
        editor: Entity<DraftEditor>,
        home: Option<(DocumentHomeKind, String)>,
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
                            tab.show_write(newer.clone());
                        }
                        this.follow_text(&document, cx);
                    }
                    DraftEvent::SameText(revision) => {
                        let revision = revision.clone();
                        editor.update(cx, |editor, cx| editor.go_on_from(revision, window, cx));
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
            home,
            locked: false,
            types: Vec::new(),
            types_read: None,
            _changes: changes,
        }
    }
}

// qual:allow(coupling, oi) reason: "The Space binds a draft to its account, project and document tab, and says when it opens and ends."
impl Projects {
    fn editing_mut(&mut self, id: &str) -> Option<&mut Editing> {
        match &mut self.documents.open.get_mut(id)?.draft {
            Draft::Open(editing) => Some(editing),
            _ => None,
        }
    }

    /// What opens the draft of a document, off the UI thread.
    fn draft_opening(
        &self,
        id: &str,
    ) -> Option<impl FnOnce(Client, String) -> DraftResult<Arc<Keeper>> + Send + 'static + use<>>
    {
        let tab = self.documents.open.iter().find(|tab| tab.row.id == id)?;
        let document = tab.record()?.clone();
        let left = self.unkept_drafts.0.clone();
        Some(move |client: Client, project: String| {
            Keeper::open(&client, &document, &project, &left)
        })
    }

    /// Brings the draft of a document up to date with its published text, or
    /// looks for one the person left. Without an answer, what is known stays.
    pub(super) fn follow_draft(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(tab) = self.documents.open.get_mut(id) else {
            return;
        };
        match &tab.draft {
            Draft::Open(editing) => {
                if let Some(record) = tab.record() {
                    let editor = editing.editor.clone();
                    editor.update(cx, |editor, cx| editor.follow_published(record, cx));
                }
                self.read_types(id, cx);
            }
            Draft::Opening { .. } => {}
            Draft::None | Draft::Left(_) => self.look_for_draft(id, cx),
        }
    }

    fn look_for_draft(&mut self, id: &str, cx: &mut Context<Self>) {
        let (Some(scope), Some(open)) = (ProjectScope::selected(self), self.draft_opening(id))
        else {
            return;
        };
        let document = id.to_owned();
        let search = scope.spawn(
            open,
            move |this, found, cx| {
                if let Ok(keeper) = &found {
                    this.found_left_text(keeper);
                }
                if let Some(tab) = this.documents.open.get_mut(&document) {
                    tab.draft_search = None;
                    if let Ok(keeper) = found {
                        tab.draft = Draft::found(keeper);
                    }
                }
                cx.notify();
            },
            cx,
        );
        if let Some(tab) = self.documents.open.get_mut(id) {
            tab.draft_search = Some(search);
        }
    }

    /// Text that was left behind is in the draft that has opened.
    fn found_left_text(&mut self, opened: &Keeper) {
        self.unkept_drafts.0.retain(|left| !left.same_draft(opened));
    }

    /// The types are only for the picker, so the editor does not wait for them.
    fn read_types(&mut self, id: &str, cx: &mut Context<Self>) {
        let scope = ProjectScope::selected(self);
        let editing = self.editing_mut(id);
        let (Some(scope), Some(editing)) = (scope, editing.filter(|open| open.types.is_empty()))
        else {
            return;
        };
        let document = id.to_owned();
        editing.types_read = Some(scope.spawn(
            |client, _| client.all_document_types(false),
            move |this, types: Result<_, Error>, cx| {
                if let (Some(editing), Ok(types)) = (this.editing_mut(&document), types) {
                    editing.types = types.items.into_iter().map(|row| row.choice).collect();
                    cx.notify();
                }
            },
            cx,
        ));
    }

    /// Opens the editor of the document on show, with the draft the person
    /// has of it or with its published text.
    pub(crate) fn edit_document(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.documents.open.active_mut() else {
            return;
        };
        let id = tab.row.id.clone();
        match &tab.draft {
            Draft::Open(_) | Draft::Opening { .. } => {}
            Draft::Left(keeper) => {
                let keeper = keeper.clone();
                // Another window can have changed or ended the draft since.
                match keeper.follow() {
                    Ok(_) if keeper.draft().is_stored() => {
                        self.start_editing(&id, keeper, window, cx);
                    }
                    Ok(_) => self.open_draft(&id, window, cx),
                    Err(error) => tab.error = Some(error.to_string()),
                }
            }
            Draft::None => self.open_draft(&id, window, cx),
        }
        cx.notify();
    }

    fn open_draft(&mut self, id: &str, window: &Window, cx: &mut Context<Self>) {
        let (Some(scope), Some(open)) = (ProjectScope::selected(self), self.draft_opening(id))
        else {
            return;
        };
        let document = id.to_owned();
        let opening = scope.spawn_in(
            open,
            move |this, opened, window, cx| this.draft_opened(&document, opened, window, cx),
            window,
            cx,
        );
        if let Some(tab) = self.documents.open.get_mut(id) {
            tab.draft_search = None;
            tab.draft = Draft::Opening { _task: opening };
        }
    }

    /// The editor takes the keyboard, so it opens only while the person still
    /// looks at the document and no dialog is over it. Otherwise the draft
    /// waits to be offered.
    fn draft_opened(
        &mut self,
        id: &str,
        opened: DraftResult<Arc<Keeper>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Ok(keeper) = &opened {
            self.found_left_text(keeper);
        }
        let looking = self.active && self.editor.is_none() && self.shows_document(id);
        let Some(tab) = self.documents.open.get_mut(id) else {
            return;
        };
        match opened {
            Ok(keeper) if looking => self.start_editing(id, keeper, window, cx),
            Ok(keeper) => tab.draft = Draft::found(keeper),
            Err(error) => {
                tab.draft = Draft::None;
                tab.error = Some(error.to_string());
            }
        }
        cx.notify();
    }

    fn start_editing(
        &mut self,
        id: &str,
        keeper: Arc<Keeper>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(tab) = self.documents.open.get_mut(id) else {
            return;
        };
        let editor = cx.new(|cx| DraftEditor::new(keeper, window, cx));
        tab.draft_search = None;
        tab.draft = Draft::Open(Editing::follow(
            id,
            editor.clone(),
            tab.destination(),
            window,
            cx,
        ));
        tab.show_from_top();
        editor.update(cx, |editor, cx| editor.begin(window, cx));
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
        let Some(editing) = tab.editing() else {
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
            tab.show_write(Box::new(record));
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
        tab.end_draft();
        let refusal = match ended {
            Ok(said) => {
                cx.emit(DashboardEvent::Toast(Toast::info(said)));
                None
            }
            Err(error) => Some(error),
        };
        if self.active && self.shows_document(id) {
            self.focus.focus(window, cx);
        }
        self.reread_document(id.to_owned(), refusal, cx);
        self.read_section(cx);
    }

    pub(crate) fn publish_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(tab) = self.documents.open.active()
            && tab.review_ready()
            && !tab.requires_review()
            && let Some(version) = tab.record().map(|record| record.version)
        {
            self.update_draft(cx, |editor, cx| editor.publish(version, window, cx));
        }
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

    /// Puts what was typed on disk before the tab of a document closes, and says
    /// whether it can. Not while something is done with the whole draft, nor if
    /// the text did not get there, which shows in the tab.
    pub(super) fn keep_before_closing(&mut self, id: &str, cx: &mut Context<Self>) -> bool {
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

    /// The drafts that are open, also in the tabs of other projects, and those
    /// that were left with text to put on disk.
    fn drafts<'a>(&'a self, cx: &'a App) -> impl Iterator<Item = &'a Arc<Keeper>> {
        let resumes = self.resumes.values().map(|resume| &resume.documents);
        resumes
            .chain([&self.documents.open])
            .flat_map(OpenDocuments::iter)
            .filter_map(OpenDocument::editing)
            .map(|editing| &editing.editor.read(cx).keeper)
            .chain(&self.unkept_drafts.0)
    }

    /// Whether text would go with the app because it cannot be put on disk.
    pub(crate) fn has_unkept_text(&self, cx: &App) -> bool {
        self.drafts(cx).any(|keeper| !keeper.is_kept())
    }

    /// Puts what was typed on disk before the drafts go with their project,
    /// their account, their window or the app.
    pub(crate) fn keep_typed_text(&mut self, cx: &App) {
        let drafts = self.drafts(cx);
        let left = drafts.filter(|keeper| keeper.keep_now().is_err());
        self.unkept_drafts = UnkeptDrafts(left.cloned().collect());
    }
}
