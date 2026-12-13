//! The sender's slot at the start of a notification row: a person's
//! coloured initials or an agent's quiet square, and the check box that
//! takes their place under the pointer or while several rows are chosen.

use gpui_kit::accesskit::Toggled;
use gpui_kit::component::{Icon, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Div, ElementId, InteractiveElement as _, IntoElement, ParentElement as _, Role,
    SharedString, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div, px,
};
use subspace_lucide::IconName;

use super::super::row_parts::ClickHandler;
use crate::avatar;
use crate::tokens::Tokens;

/// The sender's slot, as wide as a small avatar.
const LEAD_PX: f32 = 24.;
/// The check box inside the sender's slot.
const CHECK_PX: f32 = 16.;
/// The check box's inset in the sender's slot.
const CHECK_INSET_PX: f32 = (LEAD_PX - CHECK_PX) / 2.;
const HIDDEN: f32 = 0.;
const SHOWN: f32 = 1.;

/// Who a notification comes from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Sender {
    /// A person: their coloured initials.
    Person(SharedString),
    /// An agent: a quiet square with the agent glyph.
    Agent(SharedString),
}

/// One row's sender's slot, as the row renders it.
pub(super) struct Lead<'a> {
    pub(super) key: &'a SharedString,
    pub(super) sender: Option<&'a Sender>,
    pub(super) checking: bool,
    pub(super) selected: bool,
    pub(super) on_check: Option<ClickHandler>,
}

impl Lead<'_> {
    /// The slot, its mark fading for the check box under the row's hover
    /// `group`. A click on it chooses the row without opening it.
    pub(super) fn render(self, group: &SharedString, tokens: &Tokens) -> AnyElement {
        let mark = self.sender.map(|sender| {
            div()
                .absolute()
                .size_full()
                .flex()
                .items_center()
                .justify_center()
                .when(self.checking, |slot| slot.opacity(HIDDEN))
                .when(!self.checking, |slot| {
                    slot.group_hover(group.clone(), |style| style.opacity(HIDDEN))
                })
                .child(notification_sender(sender, tokens))
        });
        div()
            .id(ElementId::Name(format!("{}:check", self.key).into()))
            .test_support()
            .role(Role::CheckBox)
            .aria_label("Select")
            .aria_toggled(if self.ticked() {
                Toggled::True
            } else {
                Toggled::False
            })
            .relative()
            .flex_shrink_0()
            .size(px(LEAD_PX))
            .children(mark)
            .child(self.check_box(group, tokens))
            .when_some(self.on_check, |slot, on_check| {
                slot.on_click(move |event, window, cx| {
                    cx.stop_propagation();
                    on_check(event, window, cx);
                })
            })
            .into_any_element()
    }

    fn ticked(&self) -> bool {
        self.checking && self.selected
    }

    fn check_box(&self, group: &SharedString, tokens: &Tokens) -> Div {
        let ticked = self.ticked();
        let shown = self.checking || self.sender.is_none();
        div()
            .absolute()
            .top(px(CHECK_INSET_PX))
            .left(px(CHECK_INSET_PX))
            .size(px(CHECK_PX))
            .flex()
            .items_center()
            .justify_center()
            .rounded(tokens.control_radius)
            .border_1()
            .border_color(if ticked { tokens.accent } else { tokens.line })
            .bg(if ticked { tokens.accent } else { tokens.bg })
            .when(!shown, |check| {
                check
                    .opacity(HIDDEN)
                    .group_hover(group.clone(), |style| style.opacity(SHOWN))
            })
            .when(ticked, |check| {
                check.child(Icon::from(IconName::Check).xsmall().text_color(tokens.bg))
            })
    }
}

/// The sender's mark a notification row leads with: a person's coloured
/// initials or an agent's quiet square, for an inspector that names the
/// sender beside it.
pub fn notification_sender(sender: &Sender, tokens: &Tokens) -> AnyElement {
    match sender {
        Sender::Person(name) => avatar::person(name.clone(), None).into_any_element(),
        Sender::Agent(name) => div()
            .id(ElementId::Name(format!("agent:{name}").into()))
            .role(Role::Image)
            .aria_label(name.clone())
            .size(px(LEAD_PX))
            .flex()
            .items_center()
            .justify_center()
            .rounded(tokens.control_radius)
            .bg(tokens.pane)
            .border_1()
            .border_color(tokens.line)
            .child(Icon::from(IconName::Bot).xsmall().text_color(tokens.muted))
            .into_any_element(),
    }
}
