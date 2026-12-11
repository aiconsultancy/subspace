//! The heading of a group of notifications, such as *Today*: a chevron that
//! says whether it is folded, its name and how many it holds. A click folds
//! or unfolds it.

use std::rc::Rc;

use gpui_kit::component::{Icon, Sizable as _, h_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, ClickEvent, ElementId, InteractiveElement as _, IntoElement, ParentElement as _,
    RenderOnce, Role, SharedString, StatefulInteractiveElement as _, Styled as _,
    TestSupportExt as _, Window, div,
};
use subspace_lucide::IconName;

use super::row_parts::ClickHandler;
use super::text_edge;
use crate::tokens::Tokens;
use crate::typography;

/// A group heading in an inbox list. Build it with [`NotificationGroup::new`].
#[derive(IntoElement)]
pub struct NotificationGroup {
    key: SharedString,
    name: SharedString,
    count: usize,
    folded: bool,
    on_toggle: Option<ClickHandler>,
}

impl NotificationGroup {
    /// The heading keyed by `key`, unique in its list, for the group `name`
    /// that holds `count` notifications.
    pub fn new(key: impl Into<SharedString>, name: impl Into<SharedString>, count: usize) -> Self {
        Self {
            key: key.into(),
            name: name.into(),
            count,
            folded: false,
            on_toggle: None,
        }
    }

    pub fn folded(mut self, folded: bool) -> Self {
        self.folded = folded;
        self
    }

    pub fn on_toggle(
        mut self,
        handler: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.on_toggle = Some(Rc::new(handler));
        self
    }

    fn label(&self) -> String {
        if self.folded {
            format!("{}, {}, folded", self.name, self.count)
        } else {
            format!("{}, {}", self.name, self.count)
        }
    }
}

impl RenderOnce for NotificationGroup {
    fn render(self, _window: &mut Window, cx: &mut App) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let chevron = if self.folded {
            IconName::ChevronRight
        } else {
            IconName::ChevronDown
        };
        let mono = gpui_kit::component::ActiveTheme::theme(cx)
            .mono_font_family
            .clone();
        h_flex()
            .id(ElementId::Name(self.key.clone()))
            .test_support()
            .role(Role::Heading)
            .aria_label(self.label())
            .w_full()
            .flex_shrink_0()
            .h(tokens.row_height)
            .gap_2()
            .px(text_edge(&tokens))
            .cursor_pointer()
            .child(Icon::from(chevron).xsmall().text_color(tokens.muted))
            .child(
                typography::group_heading(div().child(self.name.clone()), cx)
                    .text_color(tokens.fg_strong),
            )
            .child(
                div()
                    .font_family(mono)
                    .text_size(tokens.caption_size())
                    .text_color(tokens.muted)
                    .child(self.count.to_string()),
            )
            .when_some(self.on_toggle, |heading, on_toggle| {
                heading.on_click(move |event, window, cx| on_toggle(event, window, cx))
            })
    }
}
