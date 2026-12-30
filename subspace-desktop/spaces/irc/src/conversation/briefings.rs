//! The briefing, normal transcript and paged revision list share one dock
//! panel. Status never borrows the transcript's scroll or read marker.
use crate::conversation::{Conversation, ConversationEvent};
use crate::hub::briefings::{Route, Scope};
mod detail;
mod history;
mod requests;
mod sheet;
mod sources;
use detail::detail;
#[cfg(test)]
pub(crate) use detail::{attention, byline};
use gpui_kit::component::{
    h_flex,
    tab::{Tab as ViewTab, TabBar},
    v_flex,
};
use gpui_kit::{
    AnyElement, App, Context, InteractiveElement as _, IntoElement as _, ParentElement as _,
    StatefulInteractiveElement as _, Styled as _, Task, TestSupportExt as _, Window, div, px,
};
use subspace_api_client::channel_status::ChannelStatus;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::dashboard::{Tokens, workspace};
use subspace_framework::lucide::IconName;

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
enum Tab {
    #[default]
    Status,
    Messages,
    History,
}

#[derive(Default)]
pub(crate) struct Panel {
    tab: Tab,
    disconnected: bool,
    page: Option<(Scope, Route, ChannelStatus)>,
    task: Option<Task<()>>,
    pub(crate) inspector: bool,
}

fn channel_glyph(route: &Route, universe: FleetUniverse) -> IconName {
    if route.ship.is_some() {
        universe.ship_glyph()
    } else {
        universe.fleet_glyph()
    }
}

impl Conversation {
    fn open_status(&mut self, cx: &mut Context<Self>) {
        self.brief = Panel::default();
        // The officer may have published while the reader was in Messages.
        // Use the hub's coalesced read even when no issue changed.
        if self.hub.read(cx).briefing(&self.buffer, cx).is_some() {
            self.hub.update(cx, |hub, _| hub.briefings.source_changed());
        }
    }

    pub(crate) fn focus_changed(&mut self, changed: bool, active: bool, cx: &mut Context<Self>) {
        if changed && active {
            self.open_status(cx);
            cx.notify();
        }
        if self.find_active != active {
            self.find_active = active;
            cx.notify();
        }
    }

    pub(super) fn sync_briefing(&mut self, cx: &mut Context<Self>) {
        if self.brief.tab == Tab::Status {
            return;
        }
        let offline = !self.hub.read(cx).channel_connected(&self.buffer);
        if std::mem::replace(&mut self.brief.disconnected, offline)
            && !offline
            && self.hub.read(cx).briefing(&self.buffer, cx).is_some()
        {
            self.brief = Panel::default();
            cx.emit(ConversationEvent::ViewChanged);
        }
        self.sync_history(cx);
    }

    pub(crate) fn reading_status(&self, cx: &App) -> bool {
        let hub = self.hub.read(cx);
        self.brief.tab != Tab::Messages
            && (hub.briefing(&self.buffer, cx).is_some() || hub.briefing_pending(&self.buffer, cx))
    }

    pub(crate) fn show_messages(&mut self, cx: &mut Context<Self>) {
        self.brief = Panel {
            tab: Tab::Messages,
            ..Panel::default()
        };
        cx.emit(ConversationEvent::ViewChanged);
        cx.notify();
    }

    pub(crate) fn status_tabs(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (route, _) = self.hub.read(cx).briefing(&self.buffer, cx)?;
        let universe = FleetUniverse::current(cx);
        let glyph = channel_glyph(&route, universe);
        let tokens = Tokens::current(cx);
        let messages = messages_label(self.hub.read(cx).message_counts(&self.buffer, cx).0);
        let tabs = TabBar::new("irc-channel-views")
            .underline()
            .selected_index(self.brief.tab as usize)
            .children([
                view_tab("Status", glyph),
                view_tab(messages, IconName::MessagesSquare),
                view_tab("Status history", IconName::Clock),
            ])
            .on_click(cx.listener(|this, ix: &usize, window, cx| this.choose(*ix, window, cx)));
        Some(
            h_flex()
                .flex_shrink_0()
                .px(workspace::text_edge(&tokens))
                .border_b_1()
                .border_color(tokens.line)
                .child(tabs)
                .into_any_element(),
        )
    }

    fn choose(&mut self, ix: usize, window: &mut Window, cx: &mut Context<Self>) {
        match ix {
            1 => {
                self.show_messages(cx);
                self.focus_composer(window, cx);
            }
            2 => self.history(None, cx),
            _ => self.open_status(cx),
        }
        cx.emit(ConversationEvent::ViewChanged);
        cx.notify();
    }

    pub(crate) fn status_body(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.brief.tab == Tab::Messages {
            return None;
        }
        if self.hub.read(cx).briefing_pending(&self.buffer, cx) {
            let messages = action_button(
                "brief-loading-messages",
                Intent::Neutral,
                Some(IconName::MessagesSquare),
                "Show messages",
            )
            .on_click(cx.listener(|this, _, window, cx| this.choose(1, window, cx)));
            return Some(
                h_flex()
                    .p_4()
                    .gap_3()
                    .child("Loading status…")
                    .child(messages)
                    .into_any_element(),
            );
        }
        let (key, status) = self.hub.read(cx).briefing(&self.buffer, cx)?;
        let status = status.clone();
        let tokens = Tokens::current(cx);
        let content = if self.brief.tab == Tab::History {
            self.revisions(&key, cx)
        } else {
            sheet::current(self, &key, &status, cx)
        };
        Some(
            div()
                .id("channel-status")
                .test_support()
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .child(
                    v_flex()
                        .gap_3()
                        .w_full()
                        .max_w(px(workspace::READING_WIDTH_PX))
                        .px_8()
                        .py_8()
                        .text_color(tokens.fg)
                        .child(content),
                )
                .into_any_element(),
        )
    }

    fn ask(&mut self, revision: Option<u64>, window: &mut Window, cx: &mut Context<Self>) {
        let prefix = revision.map_or_else(
            || "/ask ".to_owned(),
            |v| format!("/ask Regarding status revision {v}, "),
        );
        self.prepare_question(prefix, window, cx);
    }

    /// Return whether the prefix was inserted. An attachment is a draft too.
    fn prepare_question(
        &mut self,
        prefix: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        self.show_messages(cx);
        self.draft.entity.update(cx, |input, cx| {
            let empty = self.tray.is_empty() && input.text(cx).is_empty();
            if empty {
                input.set_text(&prefix, window, cx);
            }
            input.focus(window, cx);
            empty
        })
    }
}

fn messages_label(count: usize) -> String {
    if count == 0 {
        "Messages".to_owned()
    } else {
        format!("Messages ({count})")
    }
}

// Kit's icon-only tab hides its label. Compose both inside the native tab
// so the three destinations remain legible as well as keyboard accessible.
fn view_tab(label: impl Into<gpui_kit::SharedString>, glyph: IconName) -> ViewTab {
    let label = label.into();
    let icon: gpui_kit::component::Icon = glyph.into();
    ViewTab::new()
        .aria_label(label.clone())
        .child(h_flex().gap_2().child(icon.size_3p5()).child(label))
}
