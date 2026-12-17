//! Replies hidden from the transcript have no message cursor. Give their
//! inline issue and PR links a native Tab stop and the same passive preview.
use gpui_kit::component::text::InlineElement;
use gpui_kit::{
    AnyElement, AnyView, App, Div, FocusHandle, InteractiveElement as _, ParentElement as _, Role,
    ScrollHandle, SharedString, Stateful, StatefulInteractiveElement as _, Styled as _,
    Subscription, Window, div,
};
use subspace_framework::dashboard::{Tokens, anchored, reveal_focus};

use crate::markup::Ref;
use crate::text::{Opens, RefHandlers};

struct Preview {
    focus: FocusHandle,
    card: Option<AnyView>,
    _subscriptions: [Subscription; 2],
}

pub(super) fn link(
    trigger: Stateful<Div>,
    (id, found): (SharedString, &Opens),
    handlers: &RefHandlers,
    window: &mut Window,
    cx: &mut App,
) -> (Stateful<Div>, Option<ScrollHandle>) {
    let Some(links) = &handlers.reply_link else {
        return (trigger, None);
    };
    let (reference, identity) = match found {
        Opens::Ref(reference @ Ref::Issue(key)) => (reference, key),
        Opens::Ref(reference @ Ref::PullRequest(pr)) => (reference, &pr.key),
        _ => return (trigger, None),
    };
    let key = SharedString::from(format!("reply:{id}:{identity}"));
    let preview = window.use_keyed_state(key, cx, |window, cx| {
        let focus = cx.focus_handle().tab_stop(true);
        let reference = reference.clone();
        let tooltip = handlers.tooltip.clone();
        let show = cx.on_focus(&focus, window, move |this: &mut Preview, window, cx| {
            if window.last_input_was_keyboard() {
                this.card = tooltip(&reference, window, cx);
            }
            cx.notify();
        });
        let hide = cx.on_blur(&focus, window, |this, _, cx| {
            this.card = None;
            cx.notify();
        });
        Preview {
            focus,
            card: None,
            _subscriptions: [show, hide],
        }
    });
    let state = preview.read(cx);
    links.first.get_or_init(|| state.focus.clone());
    let tint = Tokens::current(cx).accent.opacity(super::FOCUS_TINT);
    let trigger = trigger
        .role(Role::Link)
        .aria_label(identity.clone())
        .track_focus(&state.focus)
        .focus_visible(move |style| style.bg(tint))
        .relative()
        .children(state.card.clone().map(|card| {
            div()
                .absolute()
                .left_0()
                .bottom_0()
                .h_0()
                .child(anchored::floating(card))
        }))
        .on_key_down(move |event, _, cx| {
            if event.keystroke.key == "escape" && preview.read(cx).card.is_some() {
                preview.update(cx, |state, cx| {
                    state.card = None;
                    cx.notify();
                });
                cx.stop_propagation();
            }
        });
    (trigger, links.scroll(cx))
}

impl crate::text::ThreadLinks {
    fn scroll(&self, cx: &App) -> Option<ScrollHandle> {
        let board = self.board.upgrade()?;
        let board = board.read(cx);
        board.threads.scroll(board.dock.focused.as_ref()?).cloned()
    }
}

/// Wrap only the link, so a reply taller than the viewport still reveals
/// the right line. Keep the text menu inside the focus scope.
pub(super) fn reveal(
    id: SharedString,
    inline: AnyElement,
    scroll: Option<ScrollHandle>,
) -> InlineElement {
    match scroll {
        Some(scroll) => InlineElement::new(reveal_focus::scope(id, &scroll, inline)),
        None => InlineElement::new(inline),
    }
}
