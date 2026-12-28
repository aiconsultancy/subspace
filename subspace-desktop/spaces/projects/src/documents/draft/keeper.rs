//! What the person types in a draft, on its way to the draft's session. The
//! editor tells the keeper at once, and a write in the background puts the
//! newest text on disk. That write shares the keeper, so it ends even if the
//! tab closes meanwhile.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError, TryLockError};

use subspace_api_client::{
    Client,
    documents::{
        CoreDocument, DocumentDraft, DocumentDraftLocation, DocumentDraftSession,
        DocumentWriteError, DraftText,
    },
};

use crate::requests::transient_read;

pub(super) type DraftResult<T> = Result<T, DocumentWriteError>;

pub(in crate::documents) struct Keeper {
    session: DocumentDraftSession,
    /// The draft as the session last returned it. A write holds it until the
    /// text is on disk, which keeps writes in order.
    draft: Mutex<DocumentDraft>,
    newest: Mutex<Newest>,
}

/// The text the editor has.
struct Newest {
    text: DraftText,
    /// Whether it is yet to be put on disk.
    unkept: bool,
}

/// What the session has stored since the last write.
pub(super) struct Followed {
    pub(super) draft: DocumentDraft,
    /// Whether that is other text.
    pub(super) other: bool,
}

impl Keeper {
    fn new(session: DocumentDraftSession, draft: DocumentDraft) -> Self {
        let newest = Newest {
            text: draft.text(),
            unkept: false,
        };
        Self {
            session,
            draft: Mutex::new(draft),
            newest: Mutex::new(newest),
        }
    }

    /// The person's draft of `document`, or its published text if they have
    /// none. Text in `left` that belongs to this draft goes to disk first. What
    /// the service has against the draft comes up once its editor delivers it.
    pub(super) fn open(
        client: &Client,
        document: &CoreDocument,
        project: &str,
        left: &[Arc<Self>],
    ) -> DraftResult<Arc<Self>> {
        let session = open_session(client, document, project)?;
        left.iter()
            .filter(|left| lock(&left.newest).unkept && left.session.same_draft(&session))
            .try_for_each(|left| left.keep_in(&session))?;
        let draft = match session.read() {
            Ok(draft) => draft,
            Err(refusal) => unless_refused(session.retained_draft()?, refusal)?,
        };
        let draft = draft.unwrap_or_else(|| DocumentDraft::new(document));
        Ok(Arc::new(Self::new(session, draft)))
    }

    /// Puts text that was left behind on disk through `session`, which the
    /// person has signed in for since.
    fn keep_in(&self, session: &DocumentDraftSession) -> DraftResult<()> {
        let again = Self::new(session.clone(), self.draft());
        again.typed(lock(&self.newest).text.clone());
        again.keep_now().map(drop)
    }

    /// Waits for a write that is running, so not for the editor to call while
    /// the person types.
    pub(super) fn draft(&self) -> DocumentDraft {
        lock(&self.draft).clone()
    }

    pub(super) fn same_draft(&self, other: &Self) -> bool {
        self.session.same_draft(&other.session)
    }

    /// Whether `text` is new, and so has to be kept.
    pub(super) fn typed(&self, text: DraftText) -> bool {
        let mut newest = lock(&self.newest);
        let new = newest.text != text;
        if new {
            *newest = Newest { text, unkept: true };
        }
        new
    }

    /// Puts the newest text on disk, and returns the draft with it.
    pub(super) fn keep(&self) -> DraftResult<DocumentDraft> {
        let mut draft = lock(&self.draft);
        let mut edit = draft.clone();
        {
            let mut newest = lock(&self.newest);
            if !std::mem::take(&mut newest.unkept) {
                return Ok(edit);
            }
            set_text(&mut edit, newest.text.clone());
        }
        let stored = self.session.retain(&edit);
        match &stored {
            Ok(stored) => draft.clone_from(stored),
            Err(_) => lock(&self.newest).unkept = true,
        }
        stored
    }

    /// Tries once more to put the newest text on disk, and says whether it is
    /// safe. Text that another window has overtaken is: it is set aside on
    /// closing.
    pub(super) fn is_kept(&self) -> bool {
        matches!(self.keep(), Ok(_) | Err(DocumentWriteError::DraftChanged))
    }

    /// Puts the newest text on disk before its editor goes, whatever another
    /// window has stored.
    pub(super) fn keep_now(&self) -> DraftResult<DocumentDraft> {
        match self.keep() {
            Err(DocumentWriteError::DraftChanged) => self.take_over(),
            result => result,
        }
    }

    /// Goes on with the text another window has stored since, and sets the
    /// text of this one aside. If the draft ended there, this text starts one
    /// of its own. It belongs on the UI thread, as `follow` does.
    pub(super) fn take_over(&self) -> DraftResult<DocumentDraft> {
        let mut draft = lock(&self.draft);
        let mut newest = lock(&self.newest);
        let own = newest.text.clone();
        let mut edit = self.session.follow(&draft)?;
        if !edit.is_stored() {
            set_text(&mut edit, own);
        } else if edit.text() != own {
            edit.set_aside.push(own);
        }
        *draft = self.session.retain(&edit)?;
        *newest = Newest {
            text: draft.text(),
            unkept: false,
        };
        Ok(draft.clone())
    }

    /// Has the draft delivered in the background, for an editor that goes. If
    /// its last text cannot be put on disk, there is nothing new to deliver.
    pub(super) fn leave(&self) {
        if let Ok(draft) = self.keep()
            && draft.location() == DocumentDraftLocation::Pending
        {
            self.session.deliver_in_background(draft);
        }
    }

    /// Sends the draft to the service and waits for the answer. If the draft
    /// changed or ended elsewhere meanwhile, `follow` takes that up.
    pub(super) fn deliver(&self) -> DraftResult<()> {
        match self.session.read() {
            Err(DocumentWriteError::DraftChanged) => Ok(()),
            result => result.map(drop),
        }
    }

    /// Takes up what the session has stored since. If the draft has ended, such
    /// as in another window, its text goes on without one. `None` while newer
    /// text is on its way to the disk, as the answer to that write brings more.
    ///
    /// Call it on the UI thread, although it reads the file, and show the text
    /// at once. If a key could come in between, its text would replace that of
    /// the other window.
    pub(super) fn follow(&self) -> DraftResult<Option<Followed>> {
        let mut draft = match self.draft.try_lock() {
            Ok(draft) => draft,
            Err(TryLockError::Poisoned(held)) => held.into_inner(),
            Err(TryLockError::WouldBlock) => return Ok(None),
        };
        let mut newest = lock(&self.newest);
        if newest.unkept {
            return Ok(None);
        }
        let stored = self.session.follow(&draft)?;
        let other = stored.text() != draft.text();
        if other {
            newest.text = stored.text();
        }
        draft.clone_from(&stored);
        Ok(Some(Followed {
            draft: stored,
            other,
        }))
    }

    /// Holds the draft as a write does.
    #[cfg(test)]
    pub(super) fn hold(&self) -> MutexGuard<'_, DocumentDraft> {
        lock(&self.draft)
    }

    /// Does something with the draft as a whole. The editor is locked
    /// meanwhile, so no newer text can come.
    pub(super) fn with_session<T>(
        &self,
        work: impl FnOnce(&DocumentDraftSession, &mut DocumentDraft) -> DraftResult<T>,
    ) -> DraftResult<T> {
        self.keep()?;
        let mut draft = self.draft();
        let result = work(&self.session, &mut draft);
        lock(&self.newest).text = draft.text();
        *lock(&self.draft) = draft;
        result
    }
}

/// What is here of a draft that could not be read from the service. If nothing
/// is, only a lost connection leaves the person free to begin.
fn unless_refused(
    draft: Option<DocumentDraft>,
    error: DocumentWriteError,
) -> DraftResult<Option<DocumentDraft>> {
    match error {
        DocumentWriteError::Read(read) if transient_read(read) => Ok(draft),
        refusal => draft.map_or(Err(refusal), |draft| Ok(Some(draft))),
    }
}

/// Goes on with `text`, and sets the text the draft had aside.
pub(super) fn replace_text(draft: &mut DocumentDraft, text: DraftText) {
    draft.set_aside.push(draft.text());
    set_text(draft, text);
}

/// Goes back to the text last set aside. The draft's own takes the first
/// place, so going back again brings every text round.
pub(super) fn bring_back(draft: &mut DocumentDraft) {
    if let Some(text) = draft.set_aside.pop() {
        draft.set_aside.insert(0, draft.text());
        set_text(draft, text);
    }
}

fn set_text(draft: &mut DocumentDraft, text: DraftText) {
    draft.title = text.title;
    draft.content = text.content;
}

/// A panic in a write leaves what it held as it was before.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
thread_local! {
    /// Where the drafts of a test are, in place of the person's own.
    pub(in crate::documents) static DIRECTORY: std::cell::RefCell<Option<std::path::PathBuf>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn open_session(
    client: &Client,
    document: &CoreDocument,
    project: &str,
) -> DraftResult<DocumentDraftSession> {
    DIRECTORY.with_borrow(|directory| match directory.clone() {
        Some(directory) => client.open_document_draft_at(document, Some(project), directory),
        None => Err(subspace_api_client::Error::Unsupported.into()),
    })
}

#[cfg(not(test))]
fn open_session(
    client: &Client,
    document: &CoreDocument,
    project: &str,
) -> DraftResult<DocumentDraftSession> {
    client.open_document_draft(document, Some(project))
}
