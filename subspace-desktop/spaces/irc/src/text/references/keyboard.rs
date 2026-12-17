//! Replies hidden from the transcript have no message cursor. Give their
//! inline issue and PR links a native Tab stop and the same passive preview.
use gpui_kit::{
    AnyView, App, Div, FocusHandle, InteractiveElement as _, ParentElement as _, Role,
    SharedString, Stateful, StatefulInteractiveElement as _, Styled as _, Subscription, Window,
    div,
};
use subspace_framework::dashboard::{Tokens, anchored};

use crate::markup::Ref;
use crate::text::{Opens, RefTooltip};

struct Preview {
    focus: FocusHandle,
    card: Option<AnyView>,
    _subscriptions: [Subscription; 2],
}

pub(super) fn link(
    trigger: Stateful<Div>,
    (id, found): (SharedString, &Opens),
    (first, tooltip): (&crate::text::ReplyLink, &RefTooltip),
    window: &mut Window,
    cx: &mut App,
) -> Stateful<Div> {
    let (reference, identity) = match found {
        Opens::Ref(reference @ Ref::Issue(key)) => (reference, key),
        Opens::Ref(reference @ Ref::PullRequest(pr)) => (reference, &pr.key),
        _ => return trigger,
    };
    let key = SharedString::from(format!("reply:{id}:{identity}"));
    let preview = window.use_keyed_state(key, cx, |window, cx| {
        let focus = cx.focus_handle().tab_stop(true);
        let reference = reference.clone();
        let tooltip = tooltip.clone();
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
    first.get_or_init(|| state.focus.clone());
    let tint = Tokens::current(cx).accent.opacity(super::FOCUS_TINT);
    trigger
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
        })
}
