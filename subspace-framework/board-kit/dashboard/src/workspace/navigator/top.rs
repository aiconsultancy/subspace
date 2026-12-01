//! The navigator at the top (`navigator_position`): one strip of lozenge
//! destination buttons in place of the leading dock.

use gpui_kit::accesskit::Toggled;
use gpui_kit::component::{ActiveTheme as _, Icon, Sizable as _, h_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, AppContext as _, Div, ElementId, Entity, FocusHandle, InteractiveElement, IntoElement,
    KeyDownEvent, ParentElement, Pixels, Role, SharedString, Stateful,
    StatefulInteractiveElement as _, Styled, TestSupportExt as _, Window,
};

use super::super::row_order::{self, NavigatorRows, Step};
use super::super::row_parts::{count_mark, with_handlers, with_menu};
use super::super::text_edge;
use super::{NavRow, Navigator, NavigatorChild};
use crate::lozenge;
use crate::overflow_toolbar::{OverflowToolbar, OverflowUnit};
use crate::tokens::Tokens;

/// The navigator at the top (`navigator_position`): one strip of lozenges,
/// the strip's height, with the header actions and the footer at its
/// trailing edge. The title does not show; it names the destination group.
pub(super) fn strip(navigator: Navigator, window: &mut Window, cx: &mut App) -> impl IntoElement {
    let tokens = Tokens::current(cx);
    let Navigator {
        title,
        actions,
        children,
        overflow_actions,
        footer,
        ..
    } = navigator;
    let toolbar = overflow_toolbar_state(window, cx);
    let (units, accessories) = project_children(children, overflow_actions);
    let trigger_min_width = (!units.is_empty()).then(|| toolbar.read(cx).trigger_min_width());
    toolbar.update(cx, |toolbar, cx| toolbar.set_units(units, cx));
    strip_layout(
        StripLayout {
            title,
            actions,
            accessories,
            footer,
            toolbar,
            trigger_min_width,
        },
        &tokens,
        window,
        cx,
    )
}

fn project_children(
    children: Vec<NavigatorChild>,
    overflow_actions: Vec<OverflowUnit>,
) -> (Vec<OverflowUnit>, Vec<gpui_kit::AnyElement>) {
    let mut units = Vec::new();
    let mut accessories = Vec::new();
    for child in children {
        match child {
            NavigatorChild::Element(element) => accessories.push(element),
            NavigatorChild::Section(label) => {
                let key = SharedString::from(format!("navigator-section:{label}"));
                units.push(OverflowUnit::inline(
                    key,
                    OverflowUnit::UNMEASURED_WIDTH,
                    move |_, cx| {
                        super::sections::nav_section_at(label.clone(), true, cx)
                            .test_support()
                            .into_any_element()
                    },
                    Vec::new(),
                ));
            }
            NavigatorChild::Row(row) if row.can_project_overflow() => {
                units.push(row.overflow_unit())
            }
            NavigatorChild::Row(row) => accessories.push(row.into_any_element()),
        }
    }
    units.extend(overflow_actions);
    (units, accessories)
}

fn overflow_toolbar_state(window: &mut Window, cx: &mut App) -> gpui_kit::Entity<OverflowToolbar> {
    window
        .use_keyed_state("workspace-navigator-overflow", cx, |_, cx| {
            cx.new(|_| OverflowToolbar::new(Vec::new()))
        })
        .read(cx)
        .clone()
}

fn strip_layout(
    content: StripLayout,
    tokens: &Tokens,
    window: &Window,
    cx: &App,
) -> impl IntoElement + use<> {
    let StripLayout {
        title,
        actions,
        accessories,
        footer,
        toolbar,
        trigger_min_width,
    } = content;
    h_flex()
        .id("workspace-navigator")
        .test_support()
        .w_full()
        .min_w_0()
        .h(super::super::strip_height(window, cx))
        .gap_2()
        .px(text_edge(tokens))
        .bg(tokens.sidebar)
        .border_b_1()
        .border_color(tokens.sidebar_line)
        .child(
            h_flex()
                .id("workspace-navigator-body")
                .test_support()
                .role(Role::Group)
                .aria_label(title)
                .flex_1()
                .min_w_0()
                .when_some(trigger_min_width, |body, width| body.min_w(width))
                .h_full()
                .items_center()
                .child(toolbar),
        )
        .when(!accessories.is_empty(), |strip| {
            strip.child(
                h_flex()
                    .h_full()
                    .flex_1()
                    .min_w_0()
                    .max_w_full()
                    .overflow_hidden()
                    .items_center()
                    .children(accessories),
            )
        })
        .children(actions)
        .children(footer.map(|footer| {
            h_flex()
                .min_w_0()
                .flex_shrink_1()
                .gap_2()
                .text_size(tokens.secondary_size())
                .text_color(tokens.muted)
                .child(footer)
        }))
}

struct StripLayout {
    title: SharedString,
    actions: Vec<gpui_kit::AnyElement>,
    accessories: Vec<gpui_kit::AnyElement>,
    footer: Option<gpui_kit::AnyElement>,
    toolbar: gpui_kit::Entity<OverflowToolbar>,
    trigger_min_width: Option<Pixels>,
}

impl NavRow {
    /// The row at the top (`navigator_position`): a toggleable lozenge.
    /// The selected visible destination or a visible fallback is the tab
    /// stop. Left and Right move focus without loading the view; Space or
    /// Enter chooses it.
    pub(super) fn lozenge(
        self,
        focus: FocusHandle,
        rows: Option<Entity<NavigatorRows>>,
        window: &mut Window,
        cx: &mut App,
    ) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let ring = focus.is_focused(window) && window.last_input_was_keyboard();
        let tab_stop = self
            .focus_stop
            .as_ref()
            .map_or(self.selected, |tab_stop| tab_stop.get());
        let focus = focus.tab_stop(tab_stop);
        let keys = arrow_keys(focus.clone(), rows.clone());
        let click = self.on_click.clone();
        let menu = self.menu.clone();
        let selected = self.selected;
        let pill = self
            .lozenge_presentation(ring, &tokens, cx.theme().mono_font_family.clone())
            .test_support()
            .when(click.is_some(), |pill| pill.track_focus(&focus))
            .on_key_down(keys);
        let pill = with_handlers(pill, focus, rows, click.clone());
        with_menu(pill, menu, click.filter(|_| !selected))
    }

    /// Shared visual and sizing path for a lozenge. This builds presentation
    /// only; focus registration, key handling and activation belong to
    /// `lozenge`, which is called only for visible rows.
    pub(super) fn lozenge_presentation(
        self,
        ring: bool,
        tokens: &Tokens,
        mono: SharedString,
    ) -> Stateful<Div> {
        let marking = self.selected.then(|| lozenge::chosen_colours(tokens));
        let text = if let Some(marking) = marking {
            marking.label
        } else if self.quiet {
            tokens.muted
        } else {
            tokens.fg
        };
        h_flex()
            .id(ElementId::Name(self.key))
            .role(Role::Button)
            .aria_label(self.label.clone())
            .aria_toggled(if self.selected {
                Toggled::True
            } else {
                Toggled::False
            })
            .map(|pill| lozenge::pill_style(pill, marking, ring, false, tokens))
            .text_size(tokens.secondary_size())
            .text_color(text)
            .children(self.leading.or_else(|| {
                self.icon.map(|icon| {
                    Icon::from(icon)
                        .xsmall()
                        .flex_shrink_0()
                        .text_color(marking.map_or(tokens.muted, |marking| marking.label))
                        .into_any_element()
                })
            }))
            .child(self.label)
            .children(self.count.map(|count| count_mark(count, mono, tokens)))
            .children(self.trailing)
    }
}

/// Left and Right move the focus to the previous or next lozenge.
fn arrow_keys(
    focus: FocusHandle,
    rows: Option<Entity<NavigatorRows>>,
) -> impl Fn(&KeyDownEvent, &mut Window, &mut App) {
    move |event, window, cx| {
        let modifiers = &event.keystroke.modifiers;
        if modifiers.control || modifiers.alt || modifiers.platform || modifiers.shift {
            return;
        }
        let step = match event.keystroke.key.as_str() {
            "left" => Step::Previous,
            "right" => Step::Next,
            _ => return,
        };
        cx.stop_propagation();
        row_order::step(rows.as_ref(), &focus, step, window, cx);
    }
}
