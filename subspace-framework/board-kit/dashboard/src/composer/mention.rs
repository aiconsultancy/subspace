//! @mention completion under a [`Composer`]'s text area. Typing `@` and
//! part of a name lists the people [`MentionPeople`] read for the current
//! source; Up and Down move the highlight, Enter or Tab inserts the chosen
//! person, Escape closes the list and a click inserts the row. The text
//! area keeps focus throughout.
//!
//! The owner decides what a mention becomes in the text: it passes a
//! [`Markup`] that writes the chosen person, such as its service's mention
//! syntax. It keeps one `Entity<MentionPeople>` per surface, points it at
//! the current source with [`MentionPeople::set_source`], and renders a
//! [`MentionCompletion`] in place of each composer. The keys are bound with
//! the shared components' keys.

mod people;
mod query;

use std::ops::Range;
use std::sync::Arc;

use gpui_kit::component::input::{InputEvent, TextareaState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, AppContext as _, Context, Entity, Focusable as _, InteractiveElement as _, IntoElement,
    KeyBinding, ParentElement as _, Render, SharedString, Styled as _, Subscription, Window,
    actions, div, px,
};

pub use people::{MentionPeople, PeopleRead};
pub use query::{mention_query, rank};

use super::Composer;
use crate::Tokens;
use crate::chat_input::completion::{self, CompletionEvent, CompletionItem, CompletionList};

const CONTEXT: &str = "ComposerMention";
/// Where the list's keys apply: the text area inside [`CONTEXT`].
const KEYS: &str = "ComposerMention > Input";
const MAX_SHOWN: usize = 8;
const MENU_MAX_WIDTH_PX: f32 = 360.;

actions!(composer_mention, [Previous, Next, Choose, Dismiss]);

/// The list's keys, ahead of the text area's own Enter, Tab and Escape.
pub(crate) fn bind_keys(cx: &mut App) {
    let context = Some(KEYS);
    cx.bind_keys([
        KeyBinding::new("up", Previous, context),
        KeyBinding::new("down", Next, context),
        KeyBinding::new("enter", Choose, context),
        KeyBinding::new("tab", Choose, context),
        KeyBinding::new("escape", Dismiss, context),
    ]);
}

/// Someone a composer can mention.
#[derive(Clone, PartialEq, Eq)]
pub struct Person {
    pub id: SharedString,
    pub name: SharedString,
    pub agent: bool,
}

impl std::fmt::Debug for Person {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Person([redacted])")
    }
}

impl Person {
    pub fn new(id: impl Into<SharedString>, name: impl Into<SharedString>, agent: bool) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            agent,
        }
    }
}

/// The text a chosen person becomes, with a space after it so typing
/// carries on.
pub type Markup = fn(&Person) -> String;

/// A composer with the @mention list under its text area.
pub struct MentionCompletion {
    composer: Entity<Composer>,
    input: Entity<TextareaState>,
    people: Entity<MentionPeople>,
    markup: Markup,
    list: Entity<CompletionList>,
    shown: Vec<Person>,
    /// The `@word` and query the list was built for.
    offer: Option<(Range<usize>, String)>,
    _subscriptions: [Subscription; 5],
}

impl MentionCompletion {
    pub fn new(
        composer: Entity<Composer>,
        people: Entity<MentionPeople>,
        markup: Markup,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let input = composer.read(cx).input();
        let list = cx.new(|cx| CompletionList::new("mention-completion", window, cx));
        let focus = input.read(cx).focus_handle(cx);
        let subscriptions = [
            cx.subscribe(&input, |this, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    this.refresh(cx);
                }
            }),
            cx.observe(&input, |this, _, cx| this.follow_cursor(cx)),
            cx.observe(&people, |this, _, cx| this.refresh(cx)),
            cx.subscribe_in(&list, window, |this, _, event, window, cx| {
                let CompletionEvent::Accept(index) = event;
                this.accept(*index, window, cx);
            }),
            cx.on_focus_out(&focus, window, |this, _, _, cx| this.dismiss(cx)),
        ];
        Self {
            composer,
            input,
            people,
            markup,
            list,
            shown: Vec::new(),
            offer: None,
            _subscriptions: subscriptions,
        }
    }

    pub fn composer(&self) -> &Entity<Composer> {
        &self.composer
    }

    /// Whether the list shows people.
    pub fn is_open(&self) -> bool {
        self.offer.is_some() && !self.shown.is_empty()
    }

    /// The names the list shows, best first.
    pub fn shown(&self) -> impl Iterator<Item = &str> {
        self.shown.iter().map(|person| person.name.as_ref())
    }

    fn query(&self, cx: &App) -> Option<(Range<usize>, String)> {
        let input = self.input.read(cx);
        let text = input.value();
        mention_query(&text, input.cursor()).map(|(range, query)| (range, query.to_owned()))
    }

    /// Rebuilds the list when the caret leaves the `@word` it was built for.
    fn follow_cursor(&mut self, cx: &mut Context<Self>) {
        if self.offer.is_some() && self.query(cx) != self.offer {
            self.refresh(cx);
        }
    }

    fn refresh(&mut self, cx: &mut Context<Self>) {
        let Some(asked) = self.query(cx) else {
            self.dismiss(cx);
            return;
        };
        let people: Option<Arc<[Person]>> = self.people.update(cx, |people, cx| people.wanted(cx));
        let shown = people
            .map(|people| {
                rank(&people, &asked.1, MAX_SHOWN)
                    .into_iter()
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        self.show(asked, shown, cx);
    }

    fn show(&mut self, asked: (Range<usize>, String), shown: Vec<Person>, cx: &mut Context<Self>) {
        if self.offer.as_ref() == Some(&asked) && self.shown == shown {
            return;
        }
        let items = shown.iter().map(item).collect();
        self.list.update(cx, |list, cx| list.show(items, cx));
        self.offer = Some(asked);
        self.shown = shown;
        cx.notify();
    }

    fn dismiss(&mut self, cx: &mut Context<Self>) {
        if self.offer.take().is_none() && self.shown.is_empty() {
            return;
        }
        self.shown.clear();
        self.list.update(cx, |list, cx| list.clear(cx));
        cx.notify();
    }

    fn accept(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let current = self.query(cx);
        let chosen = self.shown.get(index).map(self.markup);
        self.dismiss(cx);
        let (Some((range, _)), Some(markup)) = (current, chosen) else {
            return;
        };
        self.input.update(cx, |input, cx| {
            input.set_selected_range(range, cx);
            input.replace(markup, window, cx);
        });
    }

    fn choose_active(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(index) = self.list.read(cx).active() {
            self.accept(index, window, cx);
        }
    }

    fn step(&mut self, step: isize, cx: &mut Context<Self>) {
        self.list.update(cx, |list, cx| list.step(step, cx));
    }
}

fn item(person: &Person) -> CompletionItem {
    let row = CompletionItem::person(
        person.name.clone(),
        if person.agent { "agent" } else { "" },
        false,
    );
    if person.agent {
        row.spoken(format!("{}, agent", person.name))
    } else {
        row
    }
}

impl Render for MentionCompletion {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let input = self.input.read(cx);
        let open = self.is_open() && input.focus_handle(cx).is_focused(window);
        let bounds = input.input_bounds();
        let tokens = Tokens::current(cx);
        let width = bounds.size.width.min(px(MENU_MAX_WIDTH_PX));
        div()
            .w_full()
            .min_w_0()
            .when(open, |wrapper| {
                wrapper
                    .key_context(CONTEXT)
                    .on_action(cx.listener(|this, _: &Previous, _, cx| this.step(-1, cx)))
                    .on_action(cx.listener(|this, _: &Next, _, cx| this.step(1, cx)))
                    .on_action(cx.listener(|this, _: &Choose, window, cx| {
                        this.choose_active(window, cx);
                    }))
                    .on_action(cx.listener(|this, _: &Dismiss, _, cx| this.dismiss(cx)))
            })
            .child(self.composer.clone())
            .when(open, |wrapper| {
                wrapper.child(completion::popup(&self.list, bounds, width, &tokens))
            })
    }
}

#[cfg(test)]
mod tests;
