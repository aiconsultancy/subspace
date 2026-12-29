//! Posting, editing, deleting and resolving, one at a time, each at the version
//! shown. A refused write keeps its text and says why.

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::{
    Client, CommentIntent,
    documents::{DocumentComment, DocumentPassage, DocumentWriteError},
};

use super::{
    Draft, Place, Slot,
    discussion::{Discussion, Wrote},
};
use crate::requests::AccountScope;

const MAYBE_POSTED: &str =
    "The comment may have been posted. Check the comments before you post it again.";

// qual:allow(coupling, oi) reason: "A discussion writes the client's comments in the background, for the account that opened it."
impl Discussion {
    /// Opens a form in `slot`, or keeps the one that is there with its text.
    pub(super) fn start(&mut self, slot: &Slot, cx: &mut Context<Self>) {
        let started = match slot {
            Slot::Edit(id) => match self.find(id) {
                Some(comment) => Draft::edit(&comment.body, comment.version),
                None => return,
            },
            Slot::New | Slot::Reply(_) => Draft::default(),
        };
        self.drafts.entry(slot.clone()).or_insert(started);
        cx.notify();
    }

    /// Makes the new comment about `passage`, or about the whole document,
    /// with what the person had typed. One that is on its way stays as it is.
    pub(super) fn quote(&mut self, passage: Option<DocumentPassage>, cx: &mut Context<Self>) {
        if self.sending != Some(Place::Form(Slot::New)) {
            self.drafts.entry(Slot::New).or_default().passage = passage;
            self.changes += 1;
            cx.notify();
        }
    }

    /// Keeps what the person typed in `slot`. What was refused is no longer
    /// what the form holds.
    pub(super) fn type_text(&mut self, slot: &Slot, text: String, cx: &mut Context<Self>) {
        let draft = match slot {
            Slot::New => self.drafts.entry(Slot::New).or_default(),
            _ => match self.drafts.get_mut(slot) {
                Some(draft) => draft,
                None => return,
            },
        };
        if draft.text == text {
            return;
        }
        draft.text = text;
        self.settle(&Place::Form(slot.clone()));
        cx.notify();
    }

    /// Closes the form in `slot` with what is in it.
    pub(super) fn drop_draft(&mut self, slot: &Slot, cx: &mut Context<Self>) {
        let place = Place::Form(slot.clone());
        if self.sending.as_ref() != Some(&place) {
            self.drafts.remove(slot);
            self.settle(&place);
            cx.notify();
        }
    }

    /// Takes away what was refused at `place`.
    pub(super) fn settle(&mut self, place: &Place) {
        self.refused.remove(place);
    }

    pub(super) fn submit(&mut self, slot: &Slot, text: &str, cx: &mut Context<Self>) {
        if self
            .drafts
            .get(slot)
            .is_some_and(|draft| draft.text == text)
        {
            self.send(slot, cx);
        } else {
            // Another window has already changed the shared text.
            self.refused.insert(
                Place::Form(slot.clone()),
                "The text changed in another window. Check it before sending.".into(),
            );
            cx.notify();
        }
    }

    pub(super) fn send(&mut self, slot: &Slot, cx: &mut Context<Self>) {
        let place = Place::Form(slot.clone());
        if !self.accepts(slot) {
            return;
        }
        let Some(draft) = self.drafts.get(slot) else {
            return;
        };
        let (parent, edited) = match slot {
            Slot::New => (None, None),
            Slot::Reply(root) => (Some(root.as_str()), None),
            Slot::Edit(id) => (None, Some(id.clone())),
        };
        let intent = match CommentIntent::new(&draft.text, parent) {
            Ok(intent) => intent,
            Err(error) => {
                self.refused.insert(place, error.to_string());
                cx.notify();
                return;
            }
        };
        let (passage, version) = (draft.passage.clone(), draft.version);
        self.write(
            place,
            move |client, document| match edited {
                Some(id) => client.edit_document_comment(document, &id, version, &intent),
                None => client.post_document_comment(document, &intent, passage.as_ref()),
            },
            cx,
        );
    }

    pub(super) fn delete(&mut self, id: &str, version: i64, cx: &mut Context<Self>) {
        let id = id.to_owned();
        self.write(
            Place::Delete(id.clone()),
            move |client, document| client.delete_document_comment(document, &id, version),
            cx,
        );
    }

    /// Resolves the thread of the comment `root`, or opens it again.
    pub(super) fn resolve(&mut self, root: &str, resolved: bool, cx: &mut Context<Self>) {
        let Some(version) = self.find(root).map(|comment| comment.version) else {
            return;
        };
        let root = root.to_owned();
        self.write(
            Place::Resolve(root.clone()),
            move |client, document| {
                client.resolve_document_comment(document, &root, version, resolved)
            },
            cx,
        );
    }

    /// Never as another account than the one the text was typed under.
    fn write(
        &mut self,
        place: Place,
        work: impl FnOnce(&Client, &str) -> Result<DocumentComment, DocumentWriteError> + Send + 'static,
        cx: &mut Context<Self>,
    ) {
        let scope = AccountScope::now();
        if self.sending.is_some() || scope != self.scope {
            return;
        }
        self.settle(&place);
        self.sending = Some(place.clone());
        let submitted = match &place {
            Place::Form(slot) => self.drafts.get(slot).map(|draft| draft.text.clone()),
            _ => None,
        };
        let document = self.document.clone();
        let pending =
            cx.background_spawn(async move { scope.run(|client| work(client, &document)) });
        self.write = Some(cx.spawn(async move |this, cx| {
            let result = pending.await;
            _ = this.update(cx, |this, cx| {
                this.finish_write((place, submitted), result, cx)
            });
        }));
        cx.notify();
    }

    fn finish_write(
        &mut self,
        (place, submitted): (Place, Option<String>),
        result: Result<DocumentComment, DocumentWriteError>,
        cx: &mut Context<Self>,
    ) {
        self.write = None;
        self.sending = None;
        self.read = None;
        match (result, &place) {
            (Ok(saved), _) => {
                if let Place::Form(slot) = &place
                    && let Some(draft) = self.drafts.get_mut(slot)
                {
                    if submitted.as_ref() == Some(&draft.text) {
                        self.drafts.remove(slot);
                    } else if matches!(slot, Slot::Edit(_)) {
                        draft.version = saved.version;
                    }
                }
                self.apply(saved);
            }
            (Err(error), _) => {
                let words = match (&error, &place) {
                    (DocumentWriteError::Unconfirmed, Place::Form(Slot::New | Slot::Reply(_))) => {
                        MAYBE_POSTED.to_owned()
                    }
                    _ => error.to_string(),
                };
                if let Place::Form(slot) = &place
                    && let Some(draft) = self.drafts.get_mut(slot)
                {
                    draft.refused = true;
                }
                self.refused.insert(place, words);
            }
        }
        cx.emit(Wrote);
        cx.notify();
    }
}
