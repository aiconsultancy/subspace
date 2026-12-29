use gpui_kit::{
    AnyElement, App, Context, IntoElement, ParentElement as _, Styled as _, Window, div,
};
use subspace_framework::dashboard::overflow_toolbar::{OverflowToolbar, OverflowUnit};
use subspace_framework::dashboard::{measure, workspace};

use super::{focus_inside, keep_focus_drawn};
use crate::view::conversations;
use crate::{Irc, initiatives, toolbar};

/// The toolbar over the conversations' dock area.
pub(super) fn conversations_pane(
    board: &mut Irc,
    pane: workspace::Pane,
    window: &mut Window,
    cx: &mut Context<Irc>,
) -> workspace::Pane {
    let content = div()
        .relative()
        .flex_1()
        .min_h_0()
        .w_full()
        .child(board.dock.area.clone())
        .child(measure::height(board.available_height.clone()));
    pane.toolbar(pane_toolbar(board, window, cx)).child(content)
}

/// The pane's toolbar: the conversation in front on the leading side, the
/// network and channel actions on the trailing side. While the navigator is
/// hidden a menu of the conversations leads it, and names the one in front.
fn pane_toolbar(board: &mut Irc, window: &mut Window, cx: &mut Context<Irc>) -> workspace::Toolbar {
    let navigator_open = board.dock.buffers_open();
    // The conversations' tabs are the dock area's, under the toolbar, so the
    // toolbar is the pane's strip, level with the docks' headers.
    // The pickers keep to that one line: in a narrow pane the last of them
    // move into an overflow menu, after the heading has truncated.
    let mut bar = workspace::Toolbar::new("irc-toolbar").strip();
    if let Some(pickers) = leading_pickers(board, navigator_open, window, cx) {
        bar = bar.leading(pickers);
    }
    if let Some(heading) = heading(board, navigator_open, cx) {
        bar = bar.leading(heading);
    }
    match toolbar::render(board, window, cx) {
        Some(actions) => bar.trailing(actions),
        None => bar,
    }
}

/// The conversation menu while the navigator is hidden, then the initiative
/// picker, as units of one overflowing row; none without either, so the
/// heading keeps the text edge.
fn leading_pickers(
    board: &mut Irc,
    navigator_open: bool,
    window: &Window,
    cx: &mut Context<Irc>,
) -> Option<AnyElement> {
    let conversations = (!navigator_open).then(|| conversations::unit(board));
    let contexts = (!navigator_open).then(|| initiatives::units(board, cx));
    let units: Vec<_> = conversations
        .into_iter()
        .chain(contexts.into_iter().flatten())
        .chain((!navigator_open).then(|| crate::view::drafts::unit(board)))
        .collect();
    if units.is_empty() {
        drop_pickers(board, window, cx);
        return None;
    }
    Some(pickers_row(board, units, cx))
}

/// The pickers' overflowing row, whose chevron a hidden initiative picker
/// opens from.
fn pickers_row(board: &mut Irc, units: Vec<OverflowUnit>, cx: &mut Context<Irc>) -> AnyElement {
    let leading = OverflowToolbar::sync(&mut board.leading, units, cx);
    initiatives::set_toolbar(board, &leading);
    board.drafts.anchors.set_toolbar(&leading);
    div()
        .min_w_0()
        .max_w_full()
        .child(leading)
        .into_any_element()
}

/// Forgets the pickers' row once it has nothing to show, closing its
/// overflow menu if one is open, and moving focus left on its button to the
/// board's own.
fn drop_pickers(board: &mut Irc, window: &Window, cx: &mut Context<Irc>) {
    if let Some(leading) = board.leading.take() {
        let inside = focus_inside(board, window, cx);
        crate::dock::with_window(board, cx, move |board, window, cx| {
            leading.update(cx, |leading, cx| leading.dismiss(window, cx));
            keep_focus_drawn(board, inside, window, cx);
        });
    }
}

/// The conversation in front as the toolbar's heading: its name, unless a
/// menu beside it says it, then its network and topic. It takes the room
/// the leading side has left and never wraps under the picker.
fn heading(board: &Irc, named: bool, cx: &App) -> Option<AnyElement> {
    let focused = board.dock.focused.as_ref()?;
    let conversation = board.dock.open.get(focused)?.entity.read(cx);
    let heading = conversation.heading(named, cx)?;
    Some(div().flex_1().min_w_0().child(heading).into_any_element())
}
