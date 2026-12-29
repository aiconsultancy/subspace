//! Quick text replies live only in this Inbox. Each editor owns the exact
//! source it was opened for. Changing selection cannot redirect a submission.
use gpui_kit::{App, AppContext as _, Context, Entity, Subscription, Window};
use subspace_api_client::{
    Client, CommentIntent, Error, WriteError, decision_comments::DecisionCommentError,
    documents::DocumentWriteError, hub::HubStatus,
};
use subspace_framework::dashboard::{
    DashboardEvent, Toast,
    composer::{Composer, ComposerEvent},
};

use super::{Target, comments::Source};
use crate::Issues;

pub(crate) struct Draft {
    pub(crate) editor: Entity<Composer>,
    sending: bool,
    _events: Subscription,
}

impl Draft {
    #[cfg(test)]
    pub(crate) fn sending(&self) -> bool {
        self.sending
    }

    pub(crate) fn unsent(&self, cx: &App) -> bool {
        self.sending || !self.editor.read(cx).text(cx).is_empty()
    }
}

enum Failure {
    Refused(String),
    Unconfirmed,
}

fn post(client: &Client, target: &Target, parent: &str, body: &str) -> Result<(), Failure> {
    match target {
        Target::Issue(id) => CommentIntent::new(body, Some(parent))
            .and_then(|intent| client.post_comment(id, &intent))
            .map(|_| ())
            .map_err(|error| match error {
                WriteError::Unclear { .. } => Failure::Unconfirmed,
                _ => Failure::Refused(error.to_string()),
            }),
        Target::Decision(id) => client
            .post_decision_comment(id, body, Some(parent))
            .map(|_| ())
            .map_err(|error| match error {
                DecisionCommentError::Unconfirmed => Failure::Unconfirmed,
                _ => Failure::Refused(error.to_string()),
            }),
        Target::Document(id) => {
            let intent = CommentIntent::new(body, Some(parent))
                .map_err(|error| Failure::Refused(error.to_string()))?;
            if !super::comments::document_root_open(client, id, parent)
                .map_err(|error| Failure::Refused(error.to_string()))?
            {
                return Err(Failure::Refused(
                    "This thread is closed. Your reply hasn't been sent.".into(),
                ));
            }
            match client.post_document_comment(id, &intent, None) {
                Ok(_) => Ok(()),
                Err(DocumentWriteError::Unconfirmed) => Err(Failure::Unconfirmed),
                Err(error) => Err(Failure::Refused(error.to_string())),
            }
        }
    }
}

// qual:allow(coupling, oi) reason: "The board owns editor subscriptions and the guarded hand-off to a single background write."
impl Issues {
    pub(crate) fn begin_inbox_reply(
        &mut self,
        source: Source,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.reply_root(&source).is_none() || self.inbox.replies.contains_key(&source) {
            return;
        }
        let editor = cx.new(|cx| {
            let mut editor = Composer::new("Reply", "Write a reply", window, cx);
            editor.set_submit_label("Reply", cx);
            editor.focus(window, cx);
            editor
        });
        let key = source.clone();
        let events = cx.subscribe_in(&editor, window, move |this, editor, event, window, cx| {
            let Some(draft) = this.inbox.replies.get(&key) else {
                return;
            };
            if draft.sending || draft.editor != *editor {
                return;
            }
            match event {
                ComposerEvent::Cancel => {
                    this.inbox.replies.remove(&key);
                    this.focus.focus(window, cx);
                    cx.notify();
                }
                ComposerEvent::Submit(text) => this.send_inbox_reply(key.clone(), text.clone(), cx),
            }
        });
        self.inbox.replies.insert(
            source,
            Draft {
                editor,
                sending: false,
                _events: events,
            },
        );
        cx.notify();
    }

    fn send_inbox_reply(&mut self, source: Source, text: String, cx: &mut Context<Self>) {
        let Some(draft) = self.inbox.replies.get(&source) else {
            return;
        };
        let editor = draft.editor.clone();
        let (Some(hub), Some(scope), Some(parent)) =
            (self.inbox.hub(), self.inbox.scope, self.reply_root(&source))
        else {
            editor.update(cx, |editor, cx| {
                editor.set_error(
                    "Reopen the notification to check this thread before replying.",
                    cx,
                )
            });
            return;
        };
        let parent = parent.to_owned();
        let era = self.inbox.era();
        let target = source.target.clone();
        if let Some(draft) = self.inbox.replies.get_mut(&source) {
            draft.sending = true;
        }
        editor.update(cx, |editor, cx| {
            editor.set_busy(true, cx);
            editor.set_readonly(true, cx);
        });
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_spawn(async move {
                    hub.call(|client| {
                        let snapshot = hub.snapshot();
                        if client.account_changed()
                            || snapshot.generation() != scope.generation
                            || snapshot.status() != &HubStatus::Ready
                        {
                            return Err(Error::SignInNeeded);
                        }
                        Ok(post(client, &target, &parent, &text))
                    })
                    .unwrap_or(Err(Failure::Unconfirmed))
                })
                .await;
            _ = this.update(cx, |this, cx| {
                if this.inbox.current(era) {
                    this.inbox_reply_sent(&source, result, cx);
                }
            });
        })
        .detach();
    }

    fn inbox_reply_sent(
        &mut self,
        source: &Source,
        result: Result<(), Failure>,
        cx: &mut Context<Self>,
    ) {
        let Some(draft) = self.inbox.replies.get_mut(source) else {
            return;
        };
        draft.sending = false;
        match result {
            Ok(()) => {
                self.inbox.replies.remove(source);
                cx.emit(DashboardEvent::Toast(Toast::info("Reply posted.")));
            }
            Err(failure) => draft.editor.update(cx, |editor, cx| match failure {
                Failure::Refused(message) => {
                    editor.set_readonly(false, cx);
                    editor.set_error(message, cx);
                }
                Failure::Unconfirmed => {
                    editor.set_submit_enabled(false, cx);
                    editor.set_error(
                        "Reply may have posted. Check the thread before discarding this draft.",
                        cx,
                    );
                }
            }),
        }
        cx.notify();
    }
}
