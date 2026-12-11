//! The @mention list under a comment composer, shared by Issues and
//! Decisions. Typing `@` and part of a name lists the people
//! [`MentionPeople`] read for the composer's project; Up and Down move the
//! highlight, Enter or Tab inserts `@[Name](member:<id>)`, Escape closes
//! the list and a click inserts the row. The text area keeps focus
//! throughout.
//!
//! An owner keeps one `Entity<MentionPeople>` per surface, points it at the
//! current project with [`MentionPeople::set_source`], and renders a
//! [`MentionCompletion`] in place of each composer. Call [`bind_keys`] once
//! from the Space's own `bind_keys`.

use std::ops::Range;
use std::sync::Arc;

use gpui_kit::component::h_flex;
use gpui_kit::component::input::{InputEvent, TextareaState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, AppContext as _, Bounds, Context, Entity, Focusable as _, InteractiveElement as _,
    IntoElement, KeyBinding, ParentElement as _, Pixels, Render, Styled as _, Subscription, Task,
    Window, actions, div, px,
};
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::anchored;
use subspace_framework::dashboard::chat_input::completion::{
    CompletionEvent, CompletionItem, CompletionList,
};
use subspace_framework::dashboard::composer::Composer;

use super::{MentionCandidate, mention_query, rank};

const CONTEXT: &str = "MentionCompletion";
const MAX_SHOWN: usize = 8;
const MENU_GAP_PX: f32 = 6.;
const MENU_MAX_WIDTH_PX: f32 = 360.;

actions!(mention_completion, [Previous, Next, Choose, Dismiss]);

/// The list's keys, ahead of the text area's own Enter, Tab and Escape.
pub fn bind_keys(cx: &mut App) {
    let context = Some("MentionCompletion > Input");
    cx.bind_keys([
        KeyBinding::new("up", Previous, context),
        KeyBinding::new("down", Next, context),
        KeyBinding::new("enter", Choose, context),
        KeyBinding::new("tab", Choose, context),
        KeyBinding::new("escape", Dismiss, context),
    ]);
}

/// Reads who can be mentioned, off the app thread; none when it fails.
pub type PeopleRead = Arc<dyn Fn() -> Option<Vec<MentionCandidate>> + Send + Sync>;

enum PeopleState {
    Unread,
    Reading,
    Read(Arc<[MentionCandidate]>),
    Failed,
}

/// The people a surface's composers can mention, read once per project on
/// the first `@`.
pub struct MentionPeople {
    key: Option<String>,
    read: Option<PeopleRead>,
    state: PeopleState,
    /// The read in flight; dropping it cancels the read.
    task: Option<Task<()>>,
}

impl Default for MentionPeople {
    fn default() -> Self {
        Self {
            key: None,
            read: None,
            state: PeopleState::Unread,
            task: None,
        }
    }
}

impl MentionPeople {
    /// Reads people with `read` for `key`, such as a project. Another key
    /// forgets the people read before; the same key retries a failed read.
    pub fn set_source(&mut self, key: &str, read: PeopleRead, cx: &mut Context<Self>) {
        let same = self.key.as_deref() == Some(key);
        self.read = Some(read);
        if same && !matches!(self.state, PeopleState::Failed) {
            return;
        }
        self.key = Some(key.to_owned());
        self.state = PeopleState::Unread;
        self.task = None;
        cx.notify();
    }

    /// Forgets the source and the people, as when the account changes.
    pub fn clear(&mut self, cx: &mut Context<Self>) {
        self.key = None;
        self.read = None;
        self.state = PeopleState::Unread;
        self.task = None;
        cx.notify();
    }

    /// The people read so far, starting the read on first use.
    fn wanted(&mut self, cx: &mut Context<Self>) -> Option<Arc<[MentionCandidate]>> {
        match &self.state {
            PeopleState::Read(people) => return Some(people.clone()),
            PeopleState::Reading | PeopleState::Failed => return None,
            PeopleState::Unread => {}
        }
        let read = self.read.clone()?;
        let key = self.key.clone();
        let executor = cx.background_executor().clone();
        self.state = PeopleState::Reading;
        self.task = Some(cx.spawn(async move |this, cx| {
            let people = executor.spawn(async move { read() }).await;
            _ = this.update(cx, |this, cx| {
                if this.key == key {
                    this.task = None;
                    this.state = people.map_or(PeopleState::Failed, |people| {
                        PeopleState::Read(people.into())
                    });
                    cx.notify();
                }
            });
        }));
        None
    }
}

/// A composer with the @mention list under its text area.
pub struct MentionCompletion {
    composer: Entity<Composer>,
    input: Entity<TextareaState>,
    people: Entity<MentionPeople>,
    list: Entity<CompletionList>,
    shown: Vec<MentionCandidate>,
    /// The `@word` and query the list was built for.
    offer: Option<(Range<usize>, String)>,
    _subscriptions: [Subscription; 5],
}

impl MentionCompletion {
    pub fn new(
        composer: Entity<Composer>,
        people: Entity<MentionPeople>,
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
        self.shown.iter().map(|person| person.name.as_str())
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
        let people = self.people.update(cx, |people, cx| people.wanted(cx));
        let shown: Vec<MentionCandidate> = people
            .map(|people| {
                rank(&people, &asked.1, MAX_SHOWN)
                    .into_iter()
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        self.show(asked, shown, cx);
    }

    fn show(
        &mut self,
        asked: (Range<usize>, String),
        shown: Vec<MentionCandidate>,
        cx: &mut Context<Self>,
    ) {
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
        let chosen = self.shown.get(index).map(MentionCandidate::markup);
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

fn item(person: &MentionCandidate) -> CompletionItem {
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

fn menu(
    list: &Entity<CompletionList>,
    bounds: Bounds<Pixels>,
    tokens: &Tokens,
) -> impl IntoElement {
    anchored::floating_below(
        bounds,
        px(MENU_GAP_PX),
        h_flex()
            .w(bounds.size.width.min(px(MENU_MAX_WIDTH_PX)))
            .bg(tokens.pane)
            .border_1()
            .border_color(tokens.line)
            .rounded(tokens.control_radius)
            .shadow_md()
            .child(list.clone()),
    )
}

impl Render for MentionCompletion {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let input = self.input.read(cx);
        let open = self.is_open() && input.focus_handle(cx).is_focused(window);
        let bounds = input.input_bounds();
        let tokens = Tokens::current(cx);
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
                wrapper.child(menu(&self.list, bounds, &tokens))
            })
    }
}
