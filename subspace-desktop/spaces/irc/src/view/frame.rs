//! The Space in the shared workspace shell: the buffer list in the
//! navigator, the conversations' dock area in the pane under its toolbar,
//! and the focused channel's members in the inspector. The docks' switches
//! are the status bar's (`Dashboard::docks`).

use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, App, Context, InteractiveElement as _, IntoElement, KeyContext, ParentElement as _,
    Render, Styled as _, Window,
};
use subspace_framework::dashboard::workspace::{SpaceDock, SpaceDocks};
use subspace_framework::dashboard::{DASHBOARD_CONTEXT, Dashboard as _, Tokens, list, workspace};

mod conversation_pane;

use conversation_pane::conversations_pane;

use super::{bind_hub, comms, empty};
use crate::{Irc, dock, initiatives, join, toolbar};

impl Render for Irc {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        bind_hub(self, cx);
        self.text_edge = workspace::text_edge(&Tokens::current(cx));
        let configured = configured(self, cx);
        let centre = pane(self, configured, window, cx);
        let mut frame = workspace::Workspace::new("irc-workspace")
            .side_navigator()
            .pane(centre);
        // Before there is a network the status bar has no switch to bring
        // the navigator back with, and the navigator's title names the Space.
        if self.dock.buffers_open() || !configured {
            frame = frame.navigator(navigator(self, configured, window, cx));
        }
        if configured && super::inspector_open(self, cx) {
            let inspector = if self.comms.active {
                comms::inspector(self, cx)
            } else {
                super::inspector::inspector(self, cx)
            };
            frame = frame.inspector(inspector);
        }
        // The root carries the Space's key context and focus, so the board
        // stays focusable and its keys answer while the navigator, whose
        // list also tracks them, is hidden.
        let mut context = KeyContext::new_with_defaults(cx.platform_info().os);
        context.add(DASHBOARD_CONTEXT);
        context.add(Self::ID);
        v_flex()
            .key_context(context)
            .track_focus(&self.focus)
            .relative()
            .size_full()
            .child(frame)
            .children(self.initiative_menu.host())
            .children(self.drafts.anchors.view())
            .children(join::render(self, cx))
    }
}

/// Whether there is a network to show: until then the pane says so, the
/// navigator stays and there is no inspector. Never while Channels is closed
/// to someone who belongs to no initiative.
fn configured(board: &Irc, cx: &App) -> bool {
    board.hub.as_ref().is_some_and(|hub| {
        let hub = hub.read(cx);
        !hub.initiatives.closed()
            && !hub.initiatives.awaiting_read()
            && !hub.state.networks().is_empty()
    })
}

/// Whether the networks wait for the first read of the memberships.
fn awaiting_read(board: &Irc, cx: &App) -> bool {
    board
        .hub
        .as_ref()
        .is_some_and(|hub| hub.read(cx).initiatives.awaiting_read())
}

/// Whether the API that brings the person's networks cannot be reached,
/// where initiatives carry channels.
fn unreachable(board: &Irc, cx: &App) -> bool {
    subspace_api_client::capabilities().initiative_channels
        && board
            .hub
            .as_ref()
            .is_some_and(|hub| hub.read(cx).api_unreachable(cx))
}

/// Whether Channels is closed until the person belongs to an initiative.
pub(crate) fn closed(board: &Irc, cx: &App) -> bool {
    board
        .hub
        .as_ref()
        .is_some_and(|hub| hub.read(cx).initiatives.closed())
}

/// The docks the status bar's switches show: both, once there is a network
/// to show; none before.
pub(crate) fn space_docks(board: &Irc, cx: &App) -> SpaceDocks {
    if !configured(board, cx) {
        return SpaceDocks::NONE;
    }
    SpaceDocks::both(board.dock.buffers_open(), super::inspector_open(board, cx))
}

/// A dock's status bar switch was used: the buffer list or the members.
pub(crate) fn toggle_space_dock(board: &mut Irc, which: SpaceDock, cx: &mut Context<Irc>) {
    match which {
        SpaceDock::Navigator => dock::toggle_buffers(board, cx),
        SpaceDock::Inspector => dock::toggle_members(board, cx),
    }
}

/// The navigator: the Space's name, channel commands, and its
/// buffers. The shared list draws them, so the rows keep their selection,
/// keys, folding and menus.
fn navigator(
    board: &Irc,
    configured: bool,
    window: &mut Window,
    cx: &mut Context<Irc>,
) -> workspace::Navigator {
    let navigator = workspace::Navigator::new(Irc::TITLE).side_only();
    if !configured {
        return navigator;
    }
    let tokens = Tokens::current(cx);
    let buffers = list::render(board, window, cx)
        .flex_1()
        .min_h_0()
        .w_full()
        .bg(tokens.sidebar);
    let navigator = navigator.overflow_action(toolbar::navigator_menu(board, cx));
    let navigator = initiatives::navigator_controls(board, navigator, cx)
        .row(comms::nav(board, cx))
        .child(super::drafts::nav(board, cx));
    super::navigator::headquarters(board, cx)
        .into_iter()
        .fold(navigator, |navigator, row| navigator.row(row))
        .child(buffers)
}

/// The pane: the toolbar over the conversations, or what the Space says
/// before it has a network to show or while it is closed.
fn pane(
    board: &mut Irc,
    configured: bool,
    window: &mut Window,
    cx: &mut Context<Irc>,
) -> workspace::Pane {
    let pane = workspace::Pane::new("irc-pane");
    match stand_in(board, configured, cx) {
        Some(stand_in) => {
            close_hidden_menus(board, window, cx);
            pane.child(stand_in)
        }
        None if board.comms.active => comms::pane(board, cx),
        None => conversations_pane(board, pane, window, cx),
    }
}

/// What the pane shows in place of the toolbar and the conversations, if
/// anything.
fn stand_in(board: &Irc, configured: bool, cx: &App) -> Option<AnyElement> {
    Some(match &board.hub {
        None => empty::stopped(cx),
        Some(_) if closed(board, cx) => empty::not_a_member(board, cx),
        Some(_) if awaiting_read(board, cx) => empty::checking(cx),
        Some(_) if !configured && unreachable(board, cx) => empty::unreachable(board, cx),
        Some(hub) if !configured => hub.read(cx).initiative_sign_in_problem().map_or_else(
            || empty::unconfigured(board, cx),
            |problem| empty::sign_in_problem(board, problem, cx),
        ),
        Some(_) => return None,
    })
}

/// While a stand-in shows, the toolbar is not drawn, so its menus and the
/// chooser its picker opens close rather than stay open out of sight and
/// come back with it. Focus left on what is no longer drawn moves to the
/// board's own (see [`keep_focus_drawn`]).
fn close_hidden_menus(board: &Irc, window: &Window, cx: &mut Context<Irc>) {
    let open = toolbar::any_menu_open(board, cx);
    let inside = focus_inside(board, window, cx);
    if open || inside {
        crate::dock::with_window(board, cx, move |board, window, cx| {
            if open {
                toolbar::close_menus(board, window, cx);
                cx.notify();
            }
            keep_focus_drawn(board, inside, window, cx);
        });
    }
}

/// Whether focus is within the board as last drawn, but not on the board
/// itself: on a control, or a menu, that the next frame may not draw.
fn focus_inside(board: &Irc, window: &Window, cx: &App) -> bool {
    board.focus.contains_focused(window, cx) && !board.focus.is_focused(window)
}

/// Closing a menu returns focus to its button; once that button is no
/// longer drawn, focus that was `inside` the board moves to the board's own
/// focus, so keys still reach the Space and Tab starts from it.
fn keep_focus_drawn(board: &Irc, inside: bool, window: &mut Window, cx: &mut App) {
    if inside && !board.focus.contains_focused(window, cx) {
        board.focus.focus(window, cx);
    }
}
