//! The heading of a group of notifications, such as *Today*: a chevron that
//! says whether it is folded, its name and how many it holds. It is a
//! disclosure: a click, or Enter or Space while it has focus, folds or
//! unfolds it. A click leaves the keyboard focus where it was, as a
//! navigator row's does; Tab brings it here.

use std::rc::Rc;

use gpui_kit::component::{Icon, Sizable as _, h_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, ClickEvent, ElementId, FocusHandle, InteractiveElement as _, IntoElement,
    MouseButton, ParentElement as _, RenderOnce, Role, SharedString,
    StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, Window, div, px,
    transparent_black,
};
use subspace_lucide::IconName;

use super::row_parts::ClickHandler;
use crate::Activate;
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

/// The heading's border, clear until the keyboard focuses it.
const RING_PX: f32 = 1.;

impl NotificationGroup {
    /// The chevron, the name and the count.
    fn parts(&self, cx: &App, tokens: &Tokens) -> [AnyElement; 3] {
        let chevron = if self.folded {
            IconName::ChevronRight
        } else {
            IconName::ChevronDown
        };
        let mono = gpui_kit::component::ActiveTheme::theme(cx)
            .mono_font_family
            .clone();
        [
            Icon::from(chevron)
                .xsmall()
                .text_color(tokens.muted)
                .into_any_element(),
            typography::group_heading(div().child(self.name.clone()), cx)
                .text_color(tokens.fg_strong)
                .into_any_element(),
            div()
                .font_family(mono)
                .text_size(tokens.caption_size())
                .text_color(tokens.muted)
                .child(self.count.to_string())
                .into_any_element(),
        ]
    }
}

/// The heading's own focus, kept across frames, in the tab order.
fn heading_focus(id: &ElementId, window: &mut Window, cx: &mut App) -> FocusHandle {
    window
        .use_keyed_state((id.clone(), "focus"), cx, |_, cx| {
            cx.focus_handle().tab_stop(true)
        })
        .read(cx)
        .clone()
}

impl RenderOnce for NotificationGroup {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let id = ElementId::Name(self.key.clone());
        let focus = heading_focus(&id, window, cx);
        // The keyboard's ring sits where a row's fill does, inset from the
        // pane's edges; with the inset and the ring, the text starts on the
        // text edge.
        let heading = h_flex()
            .id(id)
            .test_support()
            .track_focus(&focus)
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .role(Role::Button)
            .aria_label(self.label())
            .aria_expanded(!self.folded)
            .w_full()
            .h(tokens.row_height)
            .gap_2()
            .px(tokens.pad_x - px(RING_PX))
            .rounded(tokens.control_radius)
            .border(px(RING_PX))
            .border_color(transparent_black())
            .focus_visible(|heading| heading.border_color(tokens.accent))
            .cursor_pointer()
            .children(self.parts(cx, &tokens))
            .when_some(self.on_toggle, |heading, on_toggle| {
                let activate = on_toggle.clone();
                // A focused element's click also runs on Enter or Space.
                // Where the board binds Enter to the list's Activate, the
                // action takes the key first, so the heading answers it.
                heading
                    .on_click(move |event, window, cx| on_toggle(event, window, cx))
                    .on_action(move |_: &Activate, window, cx| {
                        activate(&ClickEvent::default(), window, cx);
                    })
            });
        div()
            .w_full()
            .flex_shrink_0()
            .px(tokens.row_inset)
            .child(heading)
    }
}
