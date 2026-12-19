//! One buffer's conversation, self-contained so any host can show it: the
//! board's detail panel today, a dock panel later. It owns the buffer's
//! scroll position and composer draft, follows the hub itself, and tells its
//! host about navigation through [`ConversationEvent`]s.

pub(crate) mod briefings;
mod clock;
#[cfg(test)]
pub(crate) use clock::ticking;
pub(crate) mod find;
mod header;
pub(crate) use header::vouched_status;
mod keys;
mod owners;
mod panel;
pub(crate) mod reacting;
mod selection;

pub(crate) use keys::{KEYS, bind_keys, hover};
#[cfg(test)]
pub(crate) use keys::{focused, focused_upload, has_card};

use std::{rc::Rc, sync::Arc};

use chrono::Local;
use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, App, Context, Entity, EventEmitter, FocusHandle, InteractiveElement as _,
    IntoElement, ParentElement as _, Render, Styled as _, Subscription, TestSupportExt as _,
    WeakEntity, Window, div,
};
use subspace_client_irc::{BufferKey, Command, Target};
use subspace_framework::contracts::github::recognition::PullRequestLink;
#[cfg(test)]
use subspace_framework::dashboard::ChatInput;
use subspace_framework::dashboard::Tokens;

use crate::compose::{self, Draft};
use crate::fleet::{ChannelKind, Roster};
use crate::hub::Hub;
use crate::markup::{Mentions, Ref};
use crate::thread_status;
use crate::transcript::{self, Claim, Row, RowContext, Scroller};

/// What a conversation asks its host to do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ConversationEvent {
    /// A `#channel` or member reference was chosen.
    Open(Ref),
    OpenRequest(Box<crate::hub::attention::Request>),
    /// Focus moved into the conversation, such as its composer.
    Focused,
    ViewChanged,
    /// A message or reply changed the navigator draft count.
    DraftsChanged,
    /// Its dock panel was closed.
    Closed,
    /// The displayed local-find document changed.
    FindScopeChanged,
    /// The thread of the message with this ID was chosen, from its reply
    /// count or its request's status line.
    OpenThread(String),
    /// A channel message was clicked while reading the transcript.
    PreviewThread(String),
    /// The user chose to follow channel messages again.
    FollowThreads,
    /// The Reply in thread action also focuses the inspector’s editor.
    ReplyInThread(String),
}

pub(crate) struct Conversation {
    pub(crate) brief: briefings::Panel,
    me: WeakEntity<Self>,
    pub(crate) buffer: BufferKey,
    pub(crate) hub: Entity<Hub>,
    scroll: Scroller,
    /// Per-sync derived caches (replies, mention targets, hub stamp).
    synced: SyncCache,
    statuses: clock::Lines,
    /// Reactions on the held messages and what reacting waits to hear.
    pub(crate) reacting: reacting::Reacting,
    /// The fleet roles on the buffer's network.
    pub(crate) roster: Rc<Roster>,
    /// Which message keeps each reference's tile, read before rows show.
    pub(crate) tiles: Rc<crate::tiles::Tiles>,
    pub(crate) decision_questions: crate::decision_questions::Questions,
    pub(crate) draft: Draft,
    pub(crate) reply_drafts: compose::reply::Drafts,
    pub(crate) tray: crate::uploads::outgoing::Tray,
    pub(crate) upload_viewer: Option<crate::uploads::viewer::Viewer>,
    pub(crate) find_active: bool,
    pub(crate) find_cache: std::cell::RefCell<find::Cache>,
    find_source: Option<find::Revision>,
    focus: FocusHandle,
    /// The dock tab group holding this conversation and what its tab last
    /// showed.
    tab: panel::Tab,
    /// The line a search result opened, shown selected.
    target: Option<i64>,
    /// The transcript's keyboard focus.
    keyboard: keys::Keyboard,
    /// Tracker writes from this conversation and the open action dialog.
    pub(crate) tracker: crate::tracker::State,
    _subscriptions: Vec<Subscription>,
}

#[derive(Default)]
struct SyncCache {
    replies: Rc<transcript::replies::Counts>,
    mentions: Rc<Mentions>,
    hub_stamp: (u64, u64, u64),
}

impl EventEmitter<ConversationEvent> for Conversation {}

impl Conversation {
    /// The conversation of `buffer`, showing its latest lines.
    pub fn new(
        buffer: BufferKey,
        hub: Entity<Hub>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let draft = Draft::new(&buffer, window, cx);
        let focus = cx.focus_handle();
        let keyboard = keys::Keyboard::new(cx);
        let subscriptions = vec![
            cx.on_blur(&keyboard.handle, window, |this, _, cx| {
                keys::blurred(this, cx)
            }),
            cx.on_focus_in(&focus, window, |_, _, cx| {
                cx.emit(ConversationEvent::Focused)
            }),
            cx.observe_in(&hub, window, on_hub_notify),
            cx.observe(&draft.entity, compose::presence),
            cx.subscribe_in(&draft.entity, window, |this, _, event, window, cx| {
                compose::handle(this, event, window, cx);
            }),
        ];
        let seen_refusal = hub
            .read(cx)
            .reactions
            .refusal(&buffer)
            .map_or(0, |refusal| refusal.serial);
        let mut conversation = Self {
            brief: Default::default(),
            me: cx.entity().downgrade(),
            buffer,
            hub,
            scroll: Scroller::new(cx),
            synced: SyncCache::default(),
            statuses: clock::Lines::default(),
            reacting: reacting::Reacting::new(seen_refusal, cx),
            roster: Rc::default(),
            tiles: Rc::default(),
            decision_questions: Default::default(),
            draft,
            reply_drafts: Default::default(),
            tray: crate::uploads::outgoing::Tray::default(),
            upload_viewer: None,
            find_active: false,
            find_cache: Default::default(),
            find_source: None,
            focus,
            tab: Default::default(),
            target: None,
            keyboard,
            tracker: Default::default(),
            _subscriptions: subscriptions,
        };
        conversation.show_latest(window, cx);
        conversation
    }

    #[cfg(test)]
    pub fn composer(&self) -> &Entity<ChatInput> {
        &self.draft.entity
    }

    /// Puts the keyboard in the composer.
    pub fn focus_composer(&self, window: &mut Window, cx: &mut App) {
        if self.reading_status(cx) {
            self.focus.focus(window, cx);
            return;
        }
        self.draft
            .entity
            .update(cx, |input, cx| input.focus(window, cx));
    }

    pub fn send(&self, command: Command, cx: &mut App) {
        self.hub.update(cx, |hub, _| hub.send(command));
    }

    /// The board's measured height, which caps the composer's.
    pub fn set_available_height(&self, available: f32, cx: &mut App) {
        self.draft
            .entity
            .update(cx, |input, cx| input.set_available_height(available, cx));
    }

    /// The rows and their identities as the hub holds the buffer now.
    fn current_rows(&self, cx: &App) -> (Vec<Row>, Vec<String>) {
        let state = &self.hub.read(cx).state;
        let Some(held) = state.buffer(&self.buffer) else {
            return (Vec::new(), Vec::new());
        };
        let threads = crate::thread::has_tab(&self.roster, &self.buffer);
        let rows = transcript::rows(held, &self.buffer, &Local, threads);
        let ids = transcript::identities(&rows, &held.entries);
        (rows, ids)
    }

    /// Shows the buffer from its latest line.
    fn show_latest(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.synced.hub_stamp = crate::hub::buffer_stamp(self.hub.read(cx), &self.buffer);
        self.refresh_roster(cx);
        refresh_mentions(self, cx);
        self.refresh_replies(cx);
        self.refresh_statuses(cx);
        reacting::refresh(self, cx);
        clock::follow(self, window.window_handle(), cx);
        crate::decision_questions::follow(self, cx);
        let (rows, ids) = self.current_rows(cx);
        self.tiles = Rc::default();
        self.tiles = owners::follow(self, &rows, cx);
        self.scroll.reset(rows, ids, cx);
        _ = self
            .scroll
            .sent_echo(self.hub.read(cx).state.buffer(&self.buffer));
    }

    /// Scrolls to the line numbered `seq` and selects it, as opening a
    /// search result does. Folded progress shows its request instead. False
    /// when the buffer does not hold it.
    pub fn reveal(&mut self, seq: i64, cx: &mut Context<Self>) -> bool {
        let (rows, ids) = self.current_rows(cx);
        let shown = self
            .hub
            .read(cx)
            .state
            .buffer(&self.buffer)
            .and_then(|held| thread_status::shown_entry(held, seq));
        let index = shown.and_then(|(at, _)| transcript::row_of(&rows, at));
        self.tiles = Rc::default();
        self.tiles = owners::follow(self, &rows, cx);
        self.scroll.replace(rows, ids, cx);
        let (Some(index), Some((_, seq))) = (index, shown) else {
            return false;
        };
        self.show_messages(cx);
        self.target = Some(seq);
        self.scroll
            .state
            .update(cx, |state, cx| _ = state.scroll_to_item(index, cx));
        cx.notify();
        true
    }

    /// The line a search result opened, if any.
    #[cfg(test)]
    pub fn target(&self) -> Option<i64> {
        self.target
    }

    /// Re-reads the buffer after the hub changed, keeping the reader's place.
    fn sync(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let previous = (self.synced.replies.clone(), self.statuses.shown.clone());
        let ranks_changed = self.refresh_roster(cx);
        refresh_mentions(self, cx);
        self.sync_briefing(cx);
        self.refresh_replies(cx);
        self.refresh_statuses(cx);
        let reactions_before = reacting::refresh(self, cx);
        clock::follow(self, window.window_handle(), cx);
        crate::decision_questions::follow(self, cx);
        let (rows, ids) = self.current_rows(cx);
        let changed = if ranks_changed {
            (0..rows.len()).collect()
        } else {
            let mut changed = self.changed_reply_rows(&rows, (&*previous.0, &*previous.1), cx);
            changed.extend(reacting::changed_rows(self, &rows, &reactions_before, cx));
            changed.sort_unstable();
            changed.dedup();
            changed
        };
        let revision = self.find_active.then(|| find::revision(self, cx));
        let find_changed = self.scroll.rows() != rows || self.find_source != revision;
        self.find_source = revision;
        self.tiles = Rc::default();
        self.tiles = owners::follow(self, &rows, cx);
        self.scroll.replace(rows, ids, cx);
        self.scroll.remeasure(&changed, cx);
        if self
            .scroll
            .sent_echo(self.hub.read(cx).state.buffer(&self.buffer))
        {
            self.scroll
                .state
                .update(cx, |state, cx| state.scroll_to_end(cx));
        }
        if find_changed {
            cx.emit(ConversationEvent::FindScopeChanged);
        }
        self.refresh_tab(cx);
        compose::revalidate(self, cx);
        self.reply_drafts.revalidate(cx);
        crate::uploads::outgoing::follow(self, cx);
        crate::uploads::viewer::follow(self, cx);
        cx.notify();
        if previous.0 != self.synced.replies || previous.1 != self.statuses.shown {
            // The thread inspector sits outside the dock's cached
            // transcript. Paint both from the updated buffer in one frame.
            window.refresh();
        }
    }

    /// Root rows whose reply count or request status changed, to remeasure.
    fn changed_reply_rows(
        &self,
        rows: &[Row],
        (replies, statuses): (&transcript::replies::Counts, &thread_status::Statuses),
        cx: &App,
    ) -> Vec<usize> {
        self.hub
            .read(cx)
            .state
            .buffer(&self.buffer)
            .map(|held| {
                let entries = &held.entries;
                let mut changed = transcript::replies::changed_rows(
                    rows,
                    entries,
                    replies,
                    &*self.synced.replies,
                );
                changed.extend(transcript::replies::changed_rows(
                    rows,
                    entries,
                    statuses,
                    &*self.statuses.shown,
                ));
                changed.sort_unstable();
                changed.dedup();
                changed
            })
            .unwrap_or_default()
    }

    /// Reads the fleet roles again, keeping the shared one while they are
    /// unchanged. True when they changed, so rows that show a rank are
    /// measured again.
    fn refresh_roster(&mut self, cx: &App) -> bool {
        let roster = self.hub.read(cx).roster(&self.buffer.network, cx);
        let changed = *self.roster != *roster;
        if changed {
            self.roster = roster;
        }
        changed
    }

    fn refresh_replies(&mut self, cx: &App) {
        let counts = self
            .hub
            .read(cx)
            .state
            .buffer(&self.buffer)
            .map(|held| transcript::replies::counts(&self.buffer, held))
            .unwrap_or_default();
        self.synced.replies = Rc::new(counts);
    }

    /// Rebuilds the request status lines; markers held from before the
    /// network's current connection read as stale.
    fn refresh_statuses(&mut self, cx: &App) {
        let state = &self.hub.read(cx).state;
        let connected = state
            .network(&self.buffer.network)
            .and_then(|network| network.held_at_connect.as_ref());
        let mut statuses = state
            .buffer(&self.buffer)
            .map(|held| thread_status::statuses(held, connected))
            .unwrap_or_default();
        thread_status::expire_groups(&mut statuses, chrono::Utc::now());
        self.statuses.shown = Rc::new(statuses);
    }

    /// The shared row facts: who may be mentioned, today, and where
    /// reference clicks go.
    pub(crate) fn row_context(&self, cx: &App) -> RowContext {
        RowContext {
            conversation: self.me.clone(),
            virtual_row: None,
            reply_link: None,
            mentions: Rc::clone(&self.synced.mentions),
            today: Local::now().date_naive(),
            claim: claim(self, cx),
            upload: crate::uploads::viewer::claim(&self.me),
            target: self.target,
            selected_thread: self.reply_drafts.selected_seq(),
            hub: self.hub.downgrade(),
            focus: self.keyboard.at,
            card: self.keyboard.at.and(self.keyboard.card.clone()),
            upload_focus: keys::focused_upload(self, cx),
            // Shared counts, not copies: each row takes a reference.
            replies: Rc::clone(&self.synced.replies),
            statuses: Rc::clone(&self.statuses.shown),
            now: chrono::Utc::now(),
            roster: Rc::clone(&self.roster),
            tiles: Rc::clone(&self.tiles),
            threads: crate::thread::has_tab(&self.roster, &self.buffer),
            reactions: Rc::clone(&self.reacting.shown),
            stops: Rc::clone(&self.reacting.stops),
            can_react: self.reacting.supported,
            react_anchors: self.reacting.anchors.clone(),
            hovered: self.keyboard.hovered,
            actions: crate::transcript::actions::Availability::of(self, cx),
        }
    }

    fn row_at(&self, index: usize, cx: &App) -> (AnyElement, Vec<String>) {
        let Some(row) = self.scroll.row(index) else {
            return (div().into_any_element(), Vec::new());
        };
        let mut context = self.row_context(cx);
        context.virtual_row = Some((self.scroll.selection, self.scroll.selection_order(index)));
        let state = &self.hub.read(cx).state;
        let Some(held) = state.buffer(&self.buffer) else {
            return (div().into_any_element(), Vec::new());
        };
        transcript::row(row, held, (&self.hub, &self.buffer), &context, cx)
    }

    /// A ship channel's ship as its fleet's Fleet API reports it, while
    /// the board follows the fleet and it is live.
    fn ship_live(&self, kind: Option<&ChannelKind>, cx: &App) -> Option<crate::live::ShipLive> {
        let Some(ChannelKind::Ship { captain }) = kind else {
            return None;
        };
        let Target::Channel(channel) = &self.buffer.target else {
            return None;
        };
        let lives = &self.hub.read(cx).fleets;
        crate::live::fleet_of(lives, &self.roster, channel)?.ship(captain)
    }

    fn header_facts(&self, cx: &App) -> Option<header::HeaderFacts> {
        let state = &self.hub.read(cx).state;
        let held = state.buffer(&self.buffer);
        let network = state.network(&self.buffer.network)?;
        let topic = held
            .and_then(|held| held.topic.as_ref())
            .map(|topic| subspace_client_irc::format::strip(&topic.text));
        let (title, context) = match &self.buffer.target {
            Target::Server => (network.name.clone(), crate::view::server_summary(network)),
            Target::Query(name) | Target::Channel(name) => (name.clone(), network.name.clone()),
        };
        let kind = match &self.buffer.target {
            Target::Channel(name) => self.roster.channel(name).cloned(),
            _ => None,
        };
        let members = held.map(|held| held.members.as_slice()).unwrap_or_default();
        let ship = self.ship_live(kind.as_ref(), cx);
        let universe = subspace_framework::dashboard::avatar::FleetUniverse::current(cx);
        let live = header::live(
            kind.as_ref(),
            &network.statuses,
            members,
            ship.as_ref(),
            universe,
        );
        Some(header::HeaderFacts {
            title,
            network: context,
            topic,
            kind,
            live,
        })
    }

    /// The transcript and the line under it: agents' status lines and who
    /// is typing.
    pub fn render_transcript(&self, cx: &App) -> AnyElement {
        let tokens = Tokens::current(cx);
        let me = self.me.clone();
        let hub = self.hub.downgrade();
        let activity = transcript::activity::line(
            &self.hub.read(cx).state,
            &self.buffer,
            &self.statuses.shown,
            &tokens,
        );
        v_flex()
            .id("irc-transcript-pane")
            .test_support()
            .size_full()
            .min_w_0()
            .min_h_0()
            .child(div().flex_1().min_h_0().child(transcript::scroller(
                &self.scroll,
                selection::viewport(
                    self.scroll.selection,
                    self.me.clone(),
                    self.keyboard.handle.clone(),
                ),
                &tokens,
                move |index, _, cx| {
                    let (row, issues) = me
                        .read_with(cx, |this, cx| this.row_at(index, cx))
                        .unwrap_or_else(|_| (div().into_any_element(), Vec::new()));
                    let (uploads, issues): (Vec<_>, Vec<_>) = issues.into_iter().partition(|key| {
                        subspace_api_client::chat_uploads::canonical(key).is_some()
                    });
                    let (prs, issues): (Vec<_>, Vec<_>) = issues
                        .into_iter()
                        .partition(|key| PullRequestLink::from_key(key).is_some());
                    let (decisions, issues): (Vec<_>, _) = issues.into_iter().partition(|key| {
                        subspace_framework::contracts::decisions::link(key).is_some()
                    });
                    _ = hub.update(cx, |hub, cx| {
                        crate::decision_references::want(hub, decisions, cx);
                        crate::issues::want(hub, issues, cx);
                        crate::pull_requests::want(hub, prs, cx);
                        crate::uploads::cache::want(hub, uploads, cx);
                    });
                    row
                },
            )))
            .children(activity)
            .into_any_element()
    }
}

fn on_hub_notify(
    this: &mut Conversation,
    hub: Entity<Hub>,
    window: &mut Window,
    cx: &mut Context<Conversation>,
) {
    let needed = crate::hub::buffer_sync_needed(hub.read(cx), &this.buffer, this.synced.hub_stamp);
    this.synced.hub_stamp = crate::hub::buffer_stamp(hub.read(cx), &this.buffer);
    if needed {
        this.sync(window, cx);
    }
}

fn refresh_mentions(this: &mut Conversation, cx: &App) {
    let next = mentions_in(this.hub.read(cx), &this.buffer, cx);
    if *this.synced.mentions != next {
        this.synced.mentions = Rc::new(next);
    }
}

/// Opens message `seq`'s thread and asks the inspector to focus its editor.
pub(crate) fn reply_in_thread(
    this: &mut Conversation,
    seq: i64,
    _: &mut Window,
    cx: &mut Context<Conversation>,
) {
    let hub = this.hub.read(cx);
    let network = hub.state.network(&this.buffer.network);
    if !crate::thread::has_tab(&this.roster, &this.buffer)
        || crate::thread::reply_refusal(network).is_some()
    {
        return;
    }
    let root = hub
        .state
        .buffer(&this.buffer)
        .and_then(|held| held.entries.iter().find(|entry| entry.seq == seq))
        .and_then(|entry| entry.line.id.clone());
    if let Some(root) = root {
        cx.emit(ConversationEvent::ReplyInThread(root));
    }
}

/// Who and which issues the buffer's messages may mention.
pub(crate) fn mentions(this: &Conversation, cx: &App) -> Mentions {
    mentions_in(this.hub.read(cx), &this.buffer, cx)
}

pub(crate) fn mentions_in(hub: &Hub, buffer: &BufferKey, cx: &App) -> Mentions {
    let nicks = hub
        .state
        .buffer(buffer)
        .map(|held| Mentions::new(held.members.iter().map(|member| member.nick.as_str())))
        .unwrap_or_default();
    nicks
        .with_issues(hub.issues.keys().clone())
        .with_decisions(crate::decision_references::available(hub, cx))
}

/// Reference clicks become the conversation's [`ConversationEvent::Open`].
fn claim(conversation: &Conversation, cx: &App) -> Claim {
    let me = conversation.me.clone();
    let scope = conversation.hub.read(cx).issues.scope().cloned();
    Arc::new(move |found: &Ref, _, cx| {
        let found = found.clone();
        _ = me.update(cx, |conversation, cx| {
            let current_scope = conversation.hub.read(cx).issues.scope();
            if !matches!(found, Ref::Issue(_)) || current_scope == scope.as_ref() {
                cx.emit(ConversationEvent::Open(found));
            }
        });
    })
}

fn frame(
    conversation: &mut Conversation,
    cx: &mut Context<Conversation>,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let tokens = Tokens::current(cx);
    let header = conversation.standalone_header(&tokens, cx);
    let tabs = conversation.status_tabs(cx);
    v_flex()
        .id("irc-conversation")
        .track_focus(&conversation.focus)
        .size_full()
        .min_h_0()
        .relative()
        .bg(tokens.surface)
        .children(header)
        .children(tabs)
}

impl Render for Conversation {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.upload_viewer.is_some() {
            let content = crate::uploads::viewer::render(self, cx);
            return find::scope(self, content, cx);
        }
        let frame = frame(self, cx);
        if let Some(briefing) = self.status_body(cx) {
            let content = frame.child(briefing).into_any_element();
            return find::scope(self, content, cx);
        }
        let transcript = keys::transcript(self, cx)
            .flex_1()
            .min_h_0()
            .child(self.render_transcript(cx))
            .child(self.reacting.anchors.keyboard.clone())
            .child(self.reacting.anchors.reaction.clone());
        let notice = reacting::notice(self, cx);
        let dialog = crate::tracker::message::render(self, cx);
        let uploads = !matches!(self.buffer.target, Target::Server)
            && subspace_api_client::capabilities().chat_uploads;
        let content = frame
            .key_context(keys::CONVERSATION)
            .on_action(cx.listener(|this, _: &keys::FocusTranscript, window, cx| {
                keys::enter(this, window, cx);
            }))
            .child(transcript)
            .child(
                div()
                    .flex_shrink_0()
                    .children(notice)
                    .child(self.draft.render(
                        &self.buffer,
                        &self.tray,
                        uploads,
                        self.reply_drafts.resumable(cx),
                        cx,
                    )),
            )
            .children(dialog)
            .into_any_element();
        find::scope(self, content, cx)
    }
}
