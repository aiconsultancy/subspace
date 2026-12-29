//! The forms that a person writes comments in. Their text is the discussion's,
//! so that another window shows it as it is typed.

use crate::search::Home;
use gpui_kit::component::input::InputEvent;
use gpui_kit::{AppContext as _, Context, Entity, Subscription, Window};
use subspace_api_client::mentions::completion::{member_markup, people_read};
use subspace_framework::dashboard::composer::{
    Composer, ComposerEvent,
    mention::{MentionCompletion, MentionPeople},
};

use super::{Draft, Place, Slot, pane::CommentsPane};
use crate::requests::AccountScope;

pub(super) struct Form {
    composer: Entity<Composer>,
    pub(super) view: Entity<MentionCompletion>,
    /// What it was last told, as telling it again draws it again.
    told: Told,
    _events: [Subscription; 2],
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Told {
    sending: bool,
    held: bool,
    hint: bool,
}

const HINT: &str = "Select text to comment on a passage.";

/// Whose names complete a mention, and for which account they were read.
#[derive(Default)]
pub(super) struct Mentions {
    pub(super) people: Option<Entity<MentionPeople>>,
    source: Option<(AccountScope, Home)>,
}

impl Mentions {
    pub(super) fn follow(&mut self, home: Option<Home>, cx: &mut Context<CommentsPane>) {
        let scope = AccountScope::now();
        let source = home.map(|home| (scope, home));
        if self.source == source {
            return;
        }
        self.source.clone_from(&source);
        let people = self
            .people
            .get_or_insert_with(|| cx.new(|_| MentionPeople::default()));
        people.update(cx, |people, cx| {
            people.clear(cx);
            if let Some((scope, home)) = source {
                let key = match &home {
                    Home::Project(id) => format!("project:{id}"),
                    Home::Initiative(id) => format!("initiative:{id}"),
                };
                let read = people_read(move || {
                    scope
                        .run(|client| match &home {
                            Home::Project(id) => client.mention_candidates(id),
                            Home::Initiative(_) => client.visible_mention_candidates(),
                        })
                        .ok()
                });
                people.set_source(&key, read, cx);
            }
        });
    }

    fn people(&mut self, cx: &mut Context<CommentsPane>) -> Entity<MentionPeople> {
        self.people
            .get_or_insert_with(|| cx.new(|_| MentionPeople::default()))
            .clone()
    }
}

impl Form {
    fn new(
        slot: &Slot,
        people: Entity<MentionPeople>,
        window: &mut Window,
        cx: &mut Context<CommentsPane>,
    ) -> Self {
        let (label, submit) = match slot {
            Slot::New => ("Add a comment", "Comment"),
            Slot::Reply(_) => ("Reply", "Reply"),
            Slot::Edit(_) => ("Edit comment", "Save"),
        };
        let composer = cx.new(|cx| {
            let mut composer = Composer::new(label, "Write a comment.", window, cx);
            composer.set_retained(*slot == Slot::New, cx);
            composer.set_submit_label(submit, cx);
            composer
        });
        let input = composer.read(cx).input();
        let typed = slot.clone();
        let typing = cx.subscribe(&input, move |this, input, event, cx| {
            if matches!(event, InputEvent::Change) {
                let text = input.read(cx).value().to_string();
                this.discussion
                    .update(cx, |discussion, cx| discussion.type_text(&typed, text, cx));
            }
        });
        let sent = slot.clone();
        let sending =
            cx.subscribe_in(
                &composer,
                window,
                move |this, _, event, window, cx| match event {
                    ComposerEvent::Submit(text) if this.may_write(cx) => this
                        .discussion
                        .update(cx, |discussion, cx| discussion.submit(&sent, text, cx)),
                    ComposerEvent::Submit(_) => (),
                    ComposerEvent::Cancel => this.leave(&sent, window, cx),
                },
            );
        let view = cx
            .new(|cx| MentionCompletion::new(composer.clone(), people, member_markup, window, cx));
        Self {
            composer,
            view,
            told: Told::default(),
            _events: [typing, sending],
        }
    }

    #[cfg(test)]
    pub(super) fn text(&self, cx: &gpui_kit::App) -> String {
        self.composer.read(cx).text(cx)
    }

    /// Takes the text as the discussion has it, which another window may have
    /// changed.
    fn follow(
        &mut self,
        draft: &Draft,
        told: Told,
        window: &mut Window,
        cx: &mut Context<CommentsPane>,
    ) {
        self.composer.update(cx, |composer, cx| {
            if composer.text(cx) != draft.text {
                let text = draft.text.clone();
                composer
                    .input()
                    .update(cx, |input, cx| input.set_value(text, window, cx));
                cx.notify();
            }
            if self.told != told {
                composer.set_busy(told.sending, cx);
                composer.set_readonly(told.sending, cx);
                composer.set_submit_enabled(!told.held, cx);
                composer.set_hint(told.hint.then(|| HINT.into()), cx);
            }
        });
        self.told = told;
    }
}

// qual:allow(coupling, oi) reason: "The pane keeps one shared composer for each of the discussion's unsent texts."
impl CommentsPane {
    /// One form for each text that is not sent, and one for a new comment while
    /// the person may write.
    pub(super) fn follow_drafts(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let discussion = self.discussion.read(cx);
        let mut drafts = discussion.drafts.clone();
        let sending = discussion.sending.clone();
        if self.reading.read_only.is_none() {
            drafts.entry(Slot::New).or_default();
        }
        self.forms.retain(|slot, _| drafts.contains_key(slot));
        for (slot, draft) in &drafts {
            let told = Told {
                sending: sending.as_ref() == Some(&Place::Form(slot.clone())),
                // One write at a time, so that none is lost without a word.
                held: sending.is_some()
                    || self.reading.read_only.is_some()
                    || !self.discussion.read(cx).accepts(slot),
                hint: *slot == Slot::New && self.reading.latest && draft.passage.is_none(),
            };
            let form = match self.forms.remove(slot) {
                Some(form) => form,
                None => {
                    let form = Form::new(slot, self.mentions.people(cx), window, cx);
                    form.composer.update(cx, |composer, cx| {
                        composer.set_text(draft.original(), window, cx);
                    });
                    form
                }
            };
            self.forms
                .entry(slot.clone())
                .or_insert(form)
                .follow(draft, told, window, cx);
        }
    }

    /// Puts the cursor in the form of `slot`, which is there from now on.
    pub(super) fn write_in(&mut self, slot: &Slot, window: &mut Window, cx: &mut Context<Self>) {
        self.follow_drafts(window, cx);
        if let Some(form) = self.forms.get(slot) {
            form.composer
                .update(cx, |composer, cx| composer.focus(window, cx));
        }
        cx.notify();
    }

    /// Escape, once the composer has asked about changes. A new comment stays,
    /// and only the cursor leaves it.
    fn leave(&mut self, slot: &Slot, window: &mut Window, cx: &mut Context<Self>) {
        if *slot != Slot::New {
            self.discussion
                .update(cx, |discussion, cx| discussion.drop_draft(slot, cx));
        }
        self.focus.focus(window, cx);
        cx.notify();
    }
}
