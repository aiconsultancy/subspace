//! The navigator: the leading dock where a Space lists what there is to look
//! at, such as views, projects, networks or repositories.
//!
//! Its body is a tree of destinations, as a desktop sidebar is: each row is a
//! tree item that says whether it is selected. A row with a click handler is
//! a tab stop; the list keys move between rows (`SelectNext`,
//! `SelectPrevious`), stopping at the first and the last, and Enter or Space
//! chooses one, as a click does. A click chooses a row without taking the
//! keyboard focus, so the list keys still move the Space's own list after it.

use std::cell::Cell;
use std::rc::Rc;

use gpui_kit::component::{ActiveTheme as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, ClickEvent, ElementId, FontWeight, InteractiveElement, IntoElement,
    ParentElement, RenderOnce, Role, SharedString, StatefulInteractiveElement as _, Styled,
    TestSupportExt as _, Window, px,
};
use subspace_lucide::SvgIcon;

use super::navigator_header::{self, Head};
use crate::overflow_toolbar::OverflowUnit;

use super::row_parts::{
    ClickHandler, MenuBuilder, count_mark, fill, row_focus, with_handlers, with_menu,
};
use super::{row_order, text_edge};
use crate::row_menu::GroupedMenu;
use crate::tokens::Tokens;
use crate::truncated;

mod footer;
mod overflow;
mod row_render;
mod sections;
mod top;
use row_render::{ROW_GAP_PX, chevron, leading_mark};
pub use sections::nav_section;

/// The leading dock: a header naming the Space, a scrolling body of sections
/// and rows, and an optional footer. Add the body with `child` or `children`.
#[derive(IntoElement)]
pub struct Navigator {
    title: SharedString,
    badge: Option<SharedString>,
    actions: Vec<AnyElement>,
    children: Vec<NavigatorChild>,
    overflow_actions: Vec<OverflowUnit>,
    footer: Option<AnyElement>,
    side_only: bool,
    /// The Component gallery's preview of the title setting
    /// (`navigator_title::preview`).
    pub(super) title_preview: Option<bool>,
}

enum NavigatorChild {
    Element(AnyElement),
    Section(SharedString),
    Row(NavRow),
}

// qual:allow(dry, boilerplate) reason: "Navigator keeps a fluent API consistent with other shared components; its element ownership is not a derive-builder concern."
impl Navigator {
    /// `title` is the Space's name.
    pub fn new(title: impl Into<SharedString>) -> Self {
        Self {
            title: title.into(),
            badge: None,
            actions: Vec::new(),
            children: Vec::new(),
            overflow_actions: Vec::new(),
            footer: None,
            side_only: false,
            title_preview: None,
        }
    }

    /// A quiet word after the title, such as "Alpha".
    pub fn badge(mut self, badge: impl Into<SharedString>) -> Self {
        self.badge = Some(badge.into());
        self
    }

    /// A header control after the title, in call order.
    pub fn action(mut self, action: impl IntoElement) -> Self {
        self.actions.push(action.into_any_element());
        self
    }

    /// A trailing command that moves into the top navigator's native menu
    /// when the strip is too narrow. On the side navigator it remains in the
    /// header beside the other actions.
    pub fn overflow_action(mut self, action: OverflowUnit) -> Self {
        self.overflow_actions.push(action);
        self
    }

    /// A section caption and the destinations that follow it.
    pub fn section(mut self, label: impl Into<SharedString>) -> Self {
        self.children.push(NavigatorChild::Section(label.into()));
        self
    }

    /// Adds semantic destinations, retaining their labels, selection and
    /// activation for the top navigator's native overflow menu.
    pub fn rows(mut self, rows: impl IntoIterator<Item = NavRow>) -> Self {
        self.children
            .extend(rows.into_iter().map(NavigatorChild::Row));
        self
    }

    /// Adds one semantic destination.
    pub fn row(mut self, row: NavRow) -> Self {
        self.children.push(NavigatorChild::Row(row));
        self
    }

    /// A line pinned under the body, such as the signed-in account.
    pub fn footer(mut self, footer: impl IntoElement) -> Self {
        self.footer = Some(footer.into_any_element());
        self
    }

    /// Keeps this navigator's contents in the side-dock layout.
    pub fn side_only(mut self) -> Self {
        self.side_only = true;
        self
    }
}

impl ParentElement for Navigator {
    fn extend(&mut self, elements: impl IntoIterator<Item = AnyElement>) {
        self.children
            .extend(elements.into_iter().map(NavigatorChild::Element));
    }
}

impl RenderOnce for Navigator {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        // The rows draw after this, each taking its place in this navigator's
        // own row order.
        row_order::begin(window, cx);
        if super::navigator_position::top(cx) && !self.side_only {
            return top::strip(self, window, cx).into_any_element();
        }
        self.side(window, cx)
    }
}

impl Navigator {
    fn side(self, window: &mut Window, cx: &mut App) -> gpui_kit::AnyElement {
        let tokens = Tokens::current(cx);
        let tree_label = self.title.clone();
        // Settings › Layout can hide the title.
        let show_title = self
            .title_preview
            .unwrap_or_else(|| super::navigator_title::shown(cx));
        let head = navigator_header::head(
            Head {
                title: self.title,
                badge: self.badge,
                actions: self
                    .actions
                    .into_iter()
                    .chain(
                        self.overflow_actions
                            .into_iter()
                            .map(|unit| (unit.inline)(window, cx)),
                    )
                    .collect(),
                show_title,
            },
            window,
            cx,
        );
        v_flex()
            .id("workspace-navigator")
            .test_support()
            .size_full()
            .min_w_0()
            .bg(tokens.sidebar)
            .border_r_1()
            .border_color(tokens.sidebar_line)
            .children(head)
            .child(
                v_flex()
                    .id("workspace-navigator-body")
                    .test_support()
                    .role(Role::Tree)
                    .aria_label(tree_label)
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .py_1()
                    .children(self.children.into_iter().map(|child| side_child(child, cx))),
            )
            .children(self.footer.map(|footer| footer::foot(footer, &tokens)))
            .into_any_element()
    }
}

fn side_child(child: NavigatorChild, cx: &App) -> AnyElement {
    match child {
        NavigatorChild::Element(element) => element,
        NavigatorChild::Section(label) => sections::nav_section_at(label, false, cx)
            .test_support()
            .into_any_element(),
        NavigatorChild::Row(mut row) => {
            row.side_only = true;
            row.into_any_element()
        }
    }
}

/// One navigator destination: a glyph, a label, and a count or a mark at the
/// trailing edge. The selected row shows through its own fill.
#[derive(IntoElement)]
pub struct NavRow {
    key: SharedString,
    label: SharedString,
    icon: Option<SvgIcon>,
    leading: Option<AnyElement>,
    count: Option<SharedString>,
    trailing: Option<AnyElement>,
    selected: bool,
    focus_stop: Option<Rc<Cell<bool>>>,
    quiet: bool,
    strong: bool,
    indent: u8,
    expanded: Option<bool>,
    on_click: Option<ClickHandler>,
    menu: Option<MenuBuilder>,
    side_only: bool,
}

// qual:allow(dry, boilerplate) reason: "A controlled row's facts are independent options; a builder keeps call sites readable."
impl NavRow {
    /// `key` is the row's element id and must be unique in the navigator.
    pub fn new(key: impl Into<SharedString>, label: impl Into<SharedString>) -> Self {
        Self {
            key: key.into(),
            label: label.into(),
            icon: None,
            leading: None,
            count: None,
            trailing: None,
            selected: false,
            focus_stop: None,
            quiet: false,
            strong: false,
            indent: 0,
            expanded: None,
            on_click: None,
            menu: None,
            side_only: false,
        }
    }

    /// A decorative Lucide glyph before the label.
    pub fn icon(mut self, icon: SvgIcon) -> Self {
        self.icon = Some(icon);
        self
    }

    /// An element before the label instead of a glyph, such as a status dot.
    pub fn leading(mut self, leading: impl IntoElement) -> Self {
        self.leading = Some(leading.into_any_element());
        self
    }

    /// Quiet text at the trailing edge, such as "12" or "Connected".
    pub fn count(mut self, count: impl Into<SharedString>) -> Self {
        self.count = Some(count.into());
        self
    }

    /// An element at the trailing edge, after any count, such as an unread
    /// mark.
    pub fn trailing(mut self, trailing: impl IntoElement) -> Self {
        self.trailing = Some(trailing.into_any_element());
        self
    }

    pub fn selected(mut self, selected: bool) -> Self {
        self.selected = selected;
        self
    }

    /// Muted text, for a destination with nothing in it.
    pub fn quiet(mut self, quiet: bool) -> Self {
        self.quiet = quiet;
        self
    }

    /// Stronger text, for a parent row such as a network.
    pub fn strong(mut self, strong: bool) -> Self {
        self.strong = strong;
        self
    }

    /// Levels of indentation under a parent row.
    pub fn indent(mut self, indent: u8) -> Self {
        self.indent = indent;
        self
    }

    /// A parent row that shows or hides the rows under it: a chevron leads
    /// the row, down while `expanded`, and the tree item says which. The Space
    /// draws the rows under it, one level in, only while it is expanded. The
    /// navigator at the top is flat, so it draws no chevron there.
    pub fn expanded(mut self, expanded: bool) -> Self {
        self.expanded = Some(expanded);
        self
    }

    pub fn on_click(
        mut self,
        handler: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.on_click = Some(Rc::new(handler));
        self
    }

    /// A right-click menu built from the standard groups, which `commands`
    /// fills as the menu opens. A right-click on a row that is not selected
    /// first does what a click does, so the highlighted row is the one the
    /// menu acts on; on the selected row it only opens the menu. Without it,
    /// the row has no menu.
    pub fn menu(
        mut self,
        commands: impl Fn(&mut Window, &mut App) -> GroupedMenu + 'static,
    ) -> Self {
        self.menu = Some(Rc::new(commands));
        self
    }
}

impl RenderOnce for NavRow {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let (focus, rows) = row_focus(&self.key, self.on_click.is_some(), window, cx);
        if super::navigator_position::top(cx) && !self.side_only {
            return self.lozenge(focus, rows, window, cx).into_any_element();
        }
        let ring = focus.is_focused(window) && window.last_input_was_keyboard();
        let group = SharedString::from(format!("nav-row:{}", self.key));
        let title_id = SharedString::from(format!("nav-row-title:{}", self.key));
        let colour = self.text_colour(&tokens);
        let edge = text_edge(&tokens);
        let mono = cx.theme().mono_font_family.clone();
        let leading = leading_mark(self.leading, self.icon, &tokens);
        let row = h_flex()
            .id(ElementId::Name(self.key))
            .test_support()
            // Only a row that does something is a tab stop.
            .when(self.on_click.is_some(), |row| row.track_focus(&focus))
            .group(group.clone())
            .role(Role::TreeItem)
            .aria_label(self.label.clone())
            .aria_selected(self.selected)
            .aria_level(usize::from(self.indent) + 1)
            .when_some(self.expanded, |row, expanded| row.aria_expanded(expanded))
            .relative()
            .w_full()
            .flex_shrink_0()
            .h(tokens.row_height)
            .gap(px(ROW_GAP_PX))
            .pl(edge + tokens.indent * f32::from(self.indent))
            .pr(edge)
            .text_size(tokens.row_font)
            .text_color(colour)
            .when(self.strong, |row| row.font_weight(FontWeight::SEMIBOLD))
            .child(fill(group, self.selected, ring, &tokens))
            .children(self.expanded.map(|expanded| chevron(expanded, &tokens)))
            .children(leading)
            .child(truncated::text(title_id, self.label).flex_1())
            .children(self.count.map(|count| count_mark(count, mono, &tokens)))
            .children(self.trailing);
        let row = with_handlers(row, focus, rows, self.on_click.clone());
        // The selected row is already the one its menu acts on.
        let select = self.on_click.filter(|_| !self.selected);
        with_menu(row, self.menu, select).into_any_element()
    }
}
