//! The pane: the work area between the docks. A tab strip names what is
//! open, a toolbar holds the search, filters and actions for it, and the
//! content fills the rest.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, Div, ElementId, InteractiveElement as _, IntoElement, ParentElement, Pixels,
    RenderOnce, Stateful, Styled as _, TestSupportExt as _, Window, div, px,
};

use super::{FOCUS_RING_PX, HAIRLINE_PX, strip_height, text_edge};
use crate::icon_button::Metrics;
use crate::tokens::Tokens;

/// The work area: an optional tab strip, an optional [`Toolbar`], then the
/// content, added with `child` or `children`. The content owns its scrolling.
#[derive(IntoElement)]
pub struct Pane {
    id: ElementId,
    tabs: Option<AnyElement>,
    toolbar: Option<AnyElement>,
    children: Vec<AnyElement>,
}

impl Pane {
    pub fn new(id: impl Into<ElementId>) -> Self {
        Self {
            id: id.into(),
            tabs: None,
            toolbar: None,
            children: Vec::new(),
        }
    }

    /// The tab strip's tabs, usually a `tabs::tab_bar`. It names what is
    /// open in the pane; a Space's views belong in its navigator.
    pub fn tabs(mut self, tabs: impl IntoElement) -> Self {
        self.tabs = Some(tabs.into_any_element());
        self
    }

    pub fn toolbar(mut self, toolbar: impl IntoElement) -> Self {
        self.toolbar = Some(toolbar.into_any_element());
        self
    }
}

impl ParentElement for Pane {
    fn extend(&mut self, elements: impl IntoIterator<Item = AnyElement>) {
        self.children.extend(elements);
    }
}

impl RenderOnce for Pane {
    fn render(self, _: &mut Window, cx: &mut App) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        v_flex()
            .id(self.id)
            .test_support()
            .size_full()
            .min_w_0()
            .min_h_0()
            .bg(tokens.bg)
            .child(pane_head(self.tabs, self.toolbar, cx))
            .child(
                v_flex()
                    .id("workspace-content")
                    .test_support()
                    .flex_1()
                    .w_full()
                    .min_w_0()
                    .min_h_0()
                    .children(self.children),
            )
    }
}

/// A pane's tab strip and toolbar on their own, for a view that draws its
/// own content column, such as a shared list that keeps its detail panel
/// beside it (`list::render_under`). Either may be left out; a pane beside a
/// dock that has no tab strip makes its toolbar a [`Toolbar::strip`].
pub fn pane_head(tabs: Option<AnyElement>, toolbar: Option<AnyElement>, _cx: &App) -> Div {
    v_flex()
        .w_full()
        .min_w_0()
        .flex_shrink_0()
        .children(tabs.map(|tabs| TabStrip { tabs }))
        .children(toolbar)
}

/// The strip is exactly as tall as a dock's header ([`strip_height`]), and
/// shares the docks' surface so the open tab reads as part of the content
/// below it. Its bottom hairline lies behind the tabs, which fill the strip
/// (`tabs::pane_tab_bar`), so the open tab's fill covers it and joins the
/// content.
#[derive(IntoElement)]
struct TabStrip {
    tabs: AnyElement,
}

impl RenderOnce for TabStrip {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        h_flex()
            .id("workspace-tab-strip")
            .relative()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .h(strip_height(window, cx))
            .bg(tokens.sidebar)
            .child(
                div()
                    .absolute()
                    .left_0()
                    .bottom_0()
                    .w_full()
                    .h(px(HAIRLINE_PX))
                    .bg(tokens.line),
            )
            .child(self.tabs)
            .test_support()
    }
}

/// The pane's toolbar: search and filters on the leading side, actions on
/// the trailing side. Leading items wrap onto another line in a narrow pane,
/// unless the toolbar keeps [one line](Toolbar::one_line); trailing items
/// stay on the first. The dock switches are the status bar's (see
/// [`super::SpaceDocks`]).
#[derive(IntoElement)]
pub struct Toolbar {
    id: ElementId,
    fixed: Vec<AnyElement>,
    leading: Vec<AnyElement>,
    trailing: Vec<AnyElement>,
    layout: Layout,
}

/// The lines a toolbar lays its items out on.
#[derive(Clone, Copy)]
enum Layout {
    Wrapping,
    OneLine,
    Strip,
}

impl Toolbar {
    pub fn new(id: impl Into<ElementId>) -> Self {
        Self {
            id: id.into(),
            fixed: Vec::new(),
            leading: Vec::new(),
            trailing: Vec::new(),
            layout: Layout::Wrapping,
        }
    }

    /// An item before the leading side, in call order, that keeps its width
    /// while both sides yield theirs: Back, or the view menu that stands in
    /// for a navigator that does not show. On the leading side they would
    /// move into its overflow menu in an ordinary narrow window. In a
    /// [one-line](Self::one_line) toolbar too narrow for these items and both
    /// sides' menu buttons, the sides go together on a line below them.
    pub fn fixed(mut self, item: impl IntoElement) -> Self {
        self.fixed.push(item.into_any_element());
        self
    }

    /// A leading item, in call order: a breadcrumb, the search field, a
    /// filter.
    pub fn leading(mut self, item: impl IntoElement) -> Self {
        self.leading.push(item.into_any_element());
        self
    }

    /// A trailing item, in call order: the actions for what is open.
    pub fn trailing(mut self, item: impl IntoElement) -> Self {
        self.trailing.push(item.into_any_element());
        self
    }

    /// Each side keeps its items to one line, centred on it, for a toolbar
    /// under a tab strip whose actions may not fit. The toolbar is one line
    /// high, or two while its [fixed](Self::fixed) items leave no room for
    /// both sides. Controls that may not fit, in a narrow pane or at a large
    /// icon-button size, go in an `overflow_toolbar::OverflowToolbar` on
    /// either side, which moves the last of them into its menu. Each side
    /// keeps room for that menu's button, and the gaps between its items,
    /// while it holds anything; beyond that the trailing side yields the rest
    /// of the line, so its own overflow toolbar collapses rather than pushing
    /// the leading side out. The line clips anything else that runs past it,
    /// such as the trailing side in a line too narrow for both menu buttons.
    /// Trailing content must shrink, as an overflow toolbar does; content that
    /// cannot is clipped from its start, as the trailing side's items end at
    /// its trailing edge.
    pub fn one_line(mut self) -> Self {
        self.layout = Layout::OneLine;
        self
    }

    /// The toolbar heads a pane that has no tab strip, beside a dock. It is
    /// then the pane's strip: exactly [`strip_height`] high, as the dock
    /// headers are, so the hairlines under them are one line. Its items keep
    /// to [one line](Self::one_line).
    pub fn strip(mut self) -> Self {
        self.layout = Layout::Strip;
        self
    }
}

/// How a toolbar lays out its line: a single one, exactly `height` high,
/// each side never narrower than `reserve` (room for an overflow menu's
/// button) and the `gap`s between its items while it holds anything, and
/// with the sides below the fixed items where it `splits`; or at least this
/// high with its leading items wrapping.
enum Line {
    Single {
        height: Pixels,
        reserve: Pixels,
        gap: Pixels,
        splits: bool,
    },
    Wrapping(Pixels),
}

impl Line {
    fn frame(&self, frame: Stateful<Div>) -> Stateful<Div> {
        match *self {
            // A line too narrow for both sides' menu buttons clips the
            // trailing one rather than letting it run past the pane.
            Self::Single { height, splits, .. } => {
                let frame = frame.items_center().overflow_hidden();
                if splits {
                    frame.min_h(height).flex_wrap()
                } else {
                    frame.h(height)
                }
            }
            Self::Wrapping(least) => frame.items_start().min_h(least).py_1(),
        }
    }

    /// The fixed items, or both sides together, on the line.
    fn part(&self, part: Stateful<Div>) -> Stateful<Div> {
        match *self {
            Self::Single { height, .. } => part.items_center().h(height - px(HAIRLINE_PX)),
            Self::Wrapping(_) => part.items_start(),
        }
    }

    /// The least width of both sides together.
    fn sides_least(&self, leading: usize, trailing: usize) -> Pixels {
        let sides = [leading, trailing].map(|items| self.least(items));
        let between = match *self {
            Self::Single { gap, .. } => gap,
            Self::Wrapping(_) => Pixels::ZERO,
        };
        sides[0] + between + sides[1]
    }

    /// The leading side, holding `items` items.
    fn leading(&self, leading: Stateful<Div>, items: usize) -> Stateful<Div> {
        match self {
            Self::Single { .. } => self.reserved(ring_clip(leading), items),
            Self::Wrapping(_) => leading.flex_wrap(),
        }
    }

    /// The trailing side, holding `items` items, which end at its trailing
    /// edge however much room it keeps.
    fn trailing(&self, trailing: Stateful<Div>, items: usize) -> Stateful<Div> {
        match self {
            Self::Single { .. } => self.reserved(ring_clip(trailing), items).justify_end(),
            Self::Wrapping(_) => trailing.flex_shrink_0(),
        }
    }

    /// A single line's side's least width while it holds anything: its menu
    /// button's room, the gaps between its items, which take that room even
    /// when the item beside the menu's toolbar collapses, and a focus ring
    /// each side.
    fn reserved(&self, side: Stateful<Div>, items: usize) -> Stateful<Div> {
        side.min_w(self.least(items))
    }

    fn least(&self, items: usize) -> Pixels {
        match *self {
            Self::Single { reserve, gap, .. } if items > 0 => {
                let gaps = gap * items.saturating_sub(1) as f32;
                reserve + gaps + px(FOCUS_RING_PX + FOCUS_RING_PX)
            }
            _ => Pixels::ZERO,
        }
    }
}

/// A single line's side's clip. It spans the line's height, which holds a
/// focus ring above and below a control (`strip_height`), and reaches a ring's
/// width past the side's edges, so the rings of its first and last controls
/// show.
fn ring_clip(side: Stateful<Div>) -> Stateful<Div> {
    side.h_full()
        .items_center()
        .mx(-px(FOCUS_RING_PX))
        .px(px(FOCUS_RING_PX))
        .overflow_hidden()
}

impl RenderOnce for Toolbar {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let metrics = Metrics::current(cx);
        let gap = metrics.gap();
        let single = |height, splits| Line::Single {
            height,
            reserve: metrics.overflow_width().to_pixels(window.rem_size()),
            gap: gap.to_pixels(window.rem_size()),
            splits,
        };
        let strip = strip_height(window, cx);
        let line = match self.layout {
            Layout::Wrapping => Line::Wrapping(tokens.toolbar_height),
            Layout::OneLine => single(tokens.toolbar_height.max(strip), true),
            Layout::Strip => single(strip, false),
        };
        let frame = h_flex()
            .id(self.id)
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .gap_x(gap)
            .px(text_edge(&tokens))
            .bg(tokens.bg)
            .border_b_1()
            .border_color(tokens.line);
        let (leading_items, trailing_items) = (self.leading.len(), self.trailing.len());
        let leading = h_flex()
            .id("workspace-toolbar-leading")
            .flex_1()
            .min_w_0()
            .gap(gap)
            .children(self.leading);
        let trailing = h_flex()
            .id("workspace-toolbar-trailing")
            .gap(gap)
            .children(self.trailing);
        let fixed = (!self.fixed.is_empty()).then(|| {
            let fixed = h_flex().id("workspace-toolbar-fixed").flex_shrink_0();
            line.part(fixed).gap(gap).children(self.fixed)
        });
        let sides = h_flex().id("workspace-toolbar-sides").flex_1().gap(gap);
        let sides = line
            .part(sides)
            .min_w(line.sides_least(leading_items, trailing_items))
            .child(line.leading(leading, leading_items).test_support())
            .child(line.trailing(trailing, trailing_items).test_support());
        line.frame(frame)
            .children(fixed)
            .child(sides)
            .test_support()
    }
}
