//! The workspace shell every Space shares: a navigator dock on the leading
//! side, a pane with a tab strip and a toolbar above its content, and an
//! inspector dock on the trailing side.
//!
//! Panels tile to the window's edges and to each other, separated by
//! hairlines. The breathing room is inside each panel, on one text edge
//! ([`text_edge`]): a dock's header, its rows, the toolbar and the content all
//! start there. A Space decides which docks it shows; [`Workspace`] gives each
//! one its stored width and a draggable inner edge. The Space reports its
//! docks to the shell through `Dashboard::docks` ([`SpaceDocks`]), and the
//! shell's status bar draws a switch for each ([`dock_switch`]).

#[cfg(test)]
mod crowded_strip_tests;
mod dock_fit;
mod docks;
mod header;
mod inspector;
#[cfg(test)]
mod interaction_tests;
#[cfg(test)]
mod layout_tests;
mod navigator;
mod navigator_header;
pub mod navigator_position;
#[cfg(test)]
mod navigator_position_tests;
pub mod navigator_title;
#[cfg(test)]
mod navigator_title_tests;
mod notification_group;
mod notification_row;
#[cfg(test)]
mod notification_row_tests;
mod pane;
mod resize;
mod row_order;
mod row_parts;
#[cfg(test)]
mod strip_tests;
#[cfg(test)]
mod tests;

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, ElementId, InteractiveElement as _, IntoElement, ParentElement as _, Pixels,
    RenderOnce, Styled as _, TestSupportExt as _, Window, div, px, relative,
};

pub use dock_fit::{DockRoom, Docks};
pub use docks::{SpaceDock, SpaceDocks, dock_switch};
pub use inspector::{
    INSPECTOR_MAX_TABS, Inspector, InspectorTab, fact, fact_with_wide_label, section,
};
pub use navigator::{NavRow, Navigator, nav_section};
pub use notification_group::NotificationGroup;
pub use notification_row::{NotificationRow, Sender, notification_sender};
pub use pane::{Pane, Toolbar, pane_head};
pub use resize::{InspectorResize, NavigatorResize, inspector_width, navigator_width};

use crate::icon_button::role_target;
use crate::tokens::ButtonRole;
use crate::tokens::Tokens;

/// Reading content, such as an issue's body or a conversation, is no wider
/// than this, so a wide window does not stretch its lines.
pub const READING_WIDTH_PX: f32 = 760.;

/// The pane keeps at least this width, or the whole workspace when that is
/// narrower: the docks yield first, so they never squeeze the pane to nothing
/// or push the inspector past the workspace's edge.
pub const PANE_MIN_WIDTH_PX: f32 = 320.;
/// The pane is never wider than the workspace it sits in.
const FULL_WORKSPACE_WIDTH: f32 = 1.;

/// Where text starts inside every panel: the content inset plus the row
/// inset, the edge a shared list row's content already uses.
pub fn text_edge(tokens: &Tokens) -> Pixels {
    tokens.pad_x + tokens.row_inset
}

/// The height of every strip along the top of the workspace: the dock
/// headers, the pane's tab strip, a toolbar standing in for it
/// ([`Toolbar::strip`]) and the detail panel's bar. It is `--strip-h`, or
/// the tallest button a strip holds, with room for its focus ring above and
/// below and the hairline under it, when the theme or the icon-button size
/// makes that taller. A strip holds toolbar buttons, labelled action buttons
/// and compact segments such as the inspector's tabs, so a control in a
/// strip always fits and the hairlines under the strips stay one line.
pub fn strip_height(window: &Window, cx: &App) -> Pixels {
    let rem = window.rem_size();
    let targets = STRIP_ROLES.map(|role| role_target(role, cx).to_pixels(rem));
    fit_strip(Tokens::current(cx).strip_height, &targets)
}

/// The button roles a strip holds.
const STRIP_ROLES: [ButtonRole; 3] = [ButtonRole::Toolbar, ButtonRole::Action, ButtonRole::Compact];

/// The strip height that holds buttons `targets` high, each with its focus
/// ring above and below, over the strip's hairline.
fn fit_strip(strip: Pixels, targets: &[Pixels]) -> Pixels {
    let room = px(FOCUS_RING_PX + FOCUS_RING_PX + HAIRLINE_PX);
    targets
        .iter()
        .fold(strip, |height, target| height.max(*target + room))
}

/// GPUI Kit draws a focus ring this far outside a control
/// (`FOCUS_RING_WIDTH`, private to Kit). Whatever clips a row of controls
/// leaves this much room around them.
pub(crate) const FOCUS_RING_PX: f32 = 3.;

/// The hairline between the workspace's panels and under each strip.
pub(crate) const HAIRLINE_PX: f32 = 1.;

/// A Space's workspace: an optional navigator, the pane, and an optional
/// inspector, filling the Space's area.
#[derive(IntoElement)]
pub struct Workspace {
    id: ElementId,
    navigator: Option<AnyElement>,
    navigator_side: bool,
    pane: Option<AnyElement>,
    inspector: Option<AnyElement>,
    detail: Option<AnyElement>,
}

// qual:allow(dry, boilerplate) reason: "Each dock is an independent optional slot on a GPUI element; a fluent builder keeps call sites readable."
impl Workspace {
    pub fn new(id: impl Into<ElementId>) -> Self {
        Self {
            id: id.into(),
            navigator: None,
            navigator_side: false,
            pane: None,
            inspector: None,
            detail: None,
        }
    }

    /// The leading dock, usually a [`Navigator`]. Leave it out to hide it.
    pub fn navigator(mut self, navigator: impl IntoElement) -> Self {
        self.navigator = Some(navigator.into_any_element());
        self
    }

    /// Keeps this navigator in the leading dock when Settings › Layout puts
    /// other navigators in the top strip. Use for a navigator whose body is
    /// a custom, vertically scrolling list rather than destination rows.
    // qual:api - consumed by application Spaces outside this workspace.
    pub fn side_navigator(mut self) -> Self {
        self.navigator_side = true;
        self
    }

    /// The work area, usually a [`Pane`]. It takes the width the docks leave,
    /// and at least [`PANE_MIN_WIDTH_PX`]: in a narrow workspace the docks
    /// give up width before the pane does.
    pub fn pane(mut self, pane: impl IntoElement) -> Self {
        self.pane = Some(pane.into_any_element());
        self
    }

    /// The trailing dock, usually an [`Inspector`]. Leave it out to hide it.
    pub fn inspector(mut self, inspector: impl IntoElement) -> Self {
        self.inspector = Some(inspector.into_any_element());
        self
    }

    /// A trailing panel that owns its own width and resize edge, such as the
    /// shared detail panel (`panel::frame`). It sits where the inspector
    /// does, at the workspace's full height, so its header lines up with the
    /// tab strip. Use it or [`Self::inspector`], not both.
    pub fn detail(mut self, detail: impl IntoElement) -> Self {
        self.detail = Some(detail.into_any_element());
        self
    }
}

impl RenderOnce for Workspace {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let viewport = f32::from(window.viewport_size().width);
        let inspector = self
            .inspector
            .map(|dock| resize::inspector_slot(dock, &tokens, viewport).test_support());
        // Settings › Layout can put the navigator in a strip above the panes.
        let top = navigator_position::top(cx) && !self.navigator_side;
        let (side, strip) = if top {
            (None, self.navigator)
        } else {
            (
                self.navigator
                    .map(|dock| resize::navigator_slot(dock, &tokens, viewport).test_support()),
                None,
            )
        };
        let panes = h_flex()
            .id(self.id)
            .test_support()
            .size_full()
            .min_w_0()
            .min_h_0()
            .items_stretch()
            .bg(tokens.bg)
            .children(side)
            .child(
                div()
                    .id("workspace-pane")
                    .test_support()
                    // It starts at its least width and takes what the docks
                    // leave; it never shrinks, the docks do instead.
                    .flex_grow_1()
                    .flex_shrink_0()
                    .flex_basis(px(PANE_MIN_WIDTH_PX))
                    .min_w_0()
                    .max_w(relative(FULL_WORKSPACE_WIDTH))
                    .h_full()
                    .children(self.pane),
            )
            .children(inspector)
            .children(self.detail.map(|panel| {
                // The detail panel holds itself to this slot's width, so it
                // yields like a dock.
                div().flex_shrink_1().min_w_0().h_full().child(panel)
            }));
        column(strip, panes)
    }
}

/// The navigator strip, when the navigator is at the top, above the panes.
fn column(strip: Option<AnyElement>, panes: impl IntoElement) -> impl IntoElement {
    v_flex()
        .id("workspace-column")
        .size_full()
        .min_w_0()
        .min_h_0()
        .children(strip.map(|strip| {
            div()
                .id("workspace-navigator-strip")
                .test_support()
                .w_full()
                .flex_shrink_0()
                .child(strip)
        }))
        .child(div().flex_1().min_h_0().w_full().child(panes))
}
