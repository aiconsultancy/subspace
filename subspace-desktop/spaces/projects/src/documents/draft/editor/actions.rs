//! The changes to a draft as a whole: to publish or discard it, and to choose
//! between its text and another.

use chrono::Local;
use gpui_kit::{AppContext as _, Context, Window};
use subspace_api_client::documents::CoreDocument;

use super::{DraftEditor, DraftEvent};
use crate::documents::draft::keeper::{DraftResult, Keeper, bring_back};

// qual:allow(coupling, oi) reason: "Typing and changes to the whole draft are two concerns of one editor."
impl DraftEditor {
    /// Changes the draft as a whole, with the editor locked until `done`.
    fn lock_for<T: Send + 'static>(
        &mut self,
        work: impl FnOnce(&Keeper) -> DraftResult<T> + Send + 'static,
        done: impl FnOnce(&mut Self, T, &mut Window, &mut Context<Self>) + 'static,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.locked() {
            return;
        }
        self.delivery = None;
        self.error = None;
        let keeper = self.keeper.clone();
        let result = cx.background_spawn(async move { work(&keeper) });
        self.action = Some(cx.spawn_in(window, async move |this, cx| {
            let result = result.await;
            _ = this.update_in(cx, |this, window, cx| {
                this.action = None;
                this.draft = this.keeper.draft();
                match result {
                    Ok(value) => {
                        this.kept_at = Some(Local::now());
                        done(this, value, window, cx);
                    }
                    Err(error) => {
                        this.refused(error, window, cx);
                        if this.clash.is_none() {
                            this.deliver(window, cx);
                        }
                    }
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    pub(in crate::documents::draft) fn publish(
        &mut self,
        version: u32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.lock_for(
            move |keeper| {
                keeper
                    .with_session(|session, draft| session.publish_at_version(draft, Some(version)))
            },
            |_, revision, _, cx| cx.emit(DraftEvent::Published(revision)),
            window,
            cx,
        );
    }

    /// A newer revision has the draft's own text, so there is nothing to ask. To
    /// publish the draft again finds that out and ends it. Text set aside would go
    /// with it, so a draft that has any goes on from the revision instead, unless
    /// it was sent from here to be published.
    pub(in crate::documents::draft) fn go_on_from(
        &mut self,
        revision: Box<CoreDocument>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let draft = &self.draft;
        if draft.maybe_published() || (draft.is_stored() && draft.set_aside.is_empty()) {
            return self.publish(revision.version, window, cx);
        }
        self.lock_for(
            move |keeper| {
                keeper.with_session(|session, draft| {
                    if draft.is_stored() {
                        *draft = session.rebase(draft, &revision)?;
                    } else {
                        // Text that is no draft does not become one.
                        draft.base_revision = revision.revision_number;
                    }
                    Ok(())
                })
            },
            |this, (), window, cx| {
                this.clash = None;
                this.deliver(window, cx);
            },
            window,
            cx,
        );
    }

    pub(in crate::documents::draft) fn discard(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.lock_for(
            |keeper| {
                keeper.with_session(|session, draft| match session.discard(draft) {
                    // It is gone from here, but maybe not from the service.
                    Err(error) if matches!(session.retained_draft(), Ok(None)) => {
                        Ok(Some(error.to_string()))
                    }
                    discarded => discarded.map(|()| None),
                })
            },
            |_, error, _, cx| cx.emit(DraftEvent::Discarded(error)),
            window,
            cx,
        );
    }

    /// Goes on with the draft's own text if `keep`, or else with the other.
    pub(in crate::documents::draft) fn settle(
        &mut self,
        keep: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(clash) = &self.clash else {
            return;
        };
        let other = clash.other.clone();
        self.lock_for(
            move |keeper| {
                keeper.with_session(|session, draft| other.settle(keep, session, draft))?;
                Ok(keeper.deliver())
            },
            |this, sent, window, cx| {
                this.clash = None;
                this.show(window, cx);
                if this.delivered(sent, window, cx) {
                    this.deliver(window, cx);
                }
            },
            window,
            cx,
        );
    }

    /// Goes back to the text last set aside, and sets this one aside.
    pub(in crate::documents::draft) fn go_back(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.lock_for(
            |keeper| {
                keeper.with_session(|session, draft| {
                    let mut edit = draft.clone();
                    bring_back(&mut edit);
                    *draft = session.retain(&edit)?;
                    Ok(())
                })
            },
            |this, (), window, cx| {
                this.show(window, cx);
                this.deliver(window, cx);
            },
            window,
            cx,
        );
    }
}
