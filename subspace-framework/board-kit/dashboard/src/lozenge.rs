//! A row of lozenge radio buttons: pill-shaped choices of which exactly one is
//! chosen, such as a Space's views shown above its content. Each lozenge is a
//! radio button in a radio group. The chosen one is the group's only tab
//! stop; the arrow keys move the choice to the next or previous lozenge that
//! is not disabled, as native radio buttons do, and Space or Enter chooses
//! the focused one. A click chooses a lozenge without taking the keyboard
//! focus.

use std::rc::Rc;

use gpui_kit::accesskit::{Role, Toggled};
use gpui_kit::component::{ActiveTheme as _, Icon, Sizable as _, h_flex};
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::{
    App, ElementId, FocusHandle, Hsla, InteractiveElement, IntoElement, KeyDownEvent, MouseButton,
    ParentElement, Pixels, RenderOnce, SharedString, StatefulInteractiveElement as _, Styled,
    TestSupportExt as _, Window, div,
};
use subspace_lucide::SvgIcon;

use crate::tokens::{JoinedLozenge, Tokens};

mod style;
#[cfg(test)]
pub(crate) use style::surfaces;
pub(crate) use style::{Chosen, chosen_colours, pill_style};

/// The handler a group calls with the index of the lozenge chosen.
type SelectHandler = Rc<dyn Fn(&usize, &mut Window, &mut App)>;

/// One choice in a [`LozengeGroup`].
pub struct Lozenge {
    key: SharedString,
    label: SharedString,
    icon: Option<SvgIcon>,
    count: Option<SharedString>,
    disabled: bool,
}

// qual:allow(dry, boilerplate) reason: "Each setter is one optional part of a lozenge, in the fluent style of NavRow and the other shared components; a derived builder would not match their call sites."
impl Lozenge {
    /// `key` is unique within the group; `label` is what it says.
    pub fn new(key: impl Into<SharedString>, label: impl Into<SharedString>) -> Self {
        Self {
            key: key.into(),
            label: label.into(),
            icon: None,
            count: None,
            disabled: false,
        }
    }

    /// A glyph before the label.
    pub fn icon(mut self, icon: SvgIcon) -> Self {
        self.icon = Some(icon);
        self
    }

    /// A quiet count after the label, such as how many items the view has.
    pub fn count(mut self, count: impl Into<SharedString>) -> Self {
        self.count = Some(count.into());
        self
    }

    /// A disabled lozenge shows but cannot be chosen.
    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }
}

/// A radio group of [`Lozenge`]s.
#[derive(IntoElement)]
pub struct LozengeGroup {
    id: ElementId,
    label: SharedString,
    items: Vec<Lozenge>,
    selected: Option<usize>,
    on_select: Option<SelectHandler>,
    joined: Option<JoinedSize>,
}

#[derive(Clone, Copy)]
enum JoinedSize {
    Theme,
    Fixed { height: Pixels, padding: Pixels },
}

impl JoinedSize {
    fn resolve(self, material: JoinedLozenge) -> JoinedLozenge {
        match self {
            Self::Theme => material,
            Self::Fixed { height, padding } => JoinedLozenge {
                height,
                padding,
                ..material
            },
        }
    }
}

impl LozengeGroup {
    /// `label` is the group's accessible name, such as "Views".
    pub fn new(id: impl Into<ElementId>, label: impl Into<SharedString>) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            items: Vec::new(),
            selected: None,
            on_select: None,
            joined: None,
        }
    }

    /// Adds a lozenge after the others.
    pub fn item(mut self, item: Lozenge) -> Self {
        self.items.push(item);
        self
    }

    /// Adds lozenges after the others.
    pub fn items(mut self, items: impl IntoIterator<Item = Lozenge>) -> Self {
        self.items.extend(items);
        self
    }

    /// The chosen lozenge, if any.
    pub fn selected(mut self, index: Option<usize>) -> Self {
        self.selected = index;
        self
    }

    /// Joins the choices edge to edge using the theme's joined-lozenge controls.
    pub fn joined(id: impl Into<ElementId>, label: impl Into<SharedString>) -> Self {
        Self {
            joined: Some(JoinedSize::Theme),
            ..Self::new(id, label)
        }
    }

    /// A joined group with local dimensions and the theme's radius and tint.
    pub fn joined_with_size(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        height: Pixels,
        horizontal_padding: Pixels,
    ) -> Self {
        Self {
            joined: Some(JoinedSize::Fixed {
                height,
                padding: horizontal_padding,
            }),
            ..Self::new(id, label)
        }
    }

    /// Runs with the index of a lozenge the person chooses. Choosing the
    /// chosen lozenge again does not run it.
    pub fn on_select(mut self, handler: impl Fn(&usize, &mut Window, &mut App) + 'static) -> Self {
        self.on_select = Some(Rc::new(handler));
        self
    }
}

/// The next lozenge, after `from` in `step`'s direction, that is not
/// disabled; `None` at either end.
pub(crate) fn step_choice(disabled: &[bool], from: usize, step: isize) -> Option<usize> {
    let mut index = from as isize + step;
    while index >= 0 && (index as usize) < disabled.len() {
        if !disabled[index as usize] {
            return Some(index as usize);
        }
        index += step;
    }
    None
}

/// The lozenge that takes the group's tab stop: the chosen one, or else the
/// first that is not disabled.
pub(crate) fn tab_stop(disabled: &[bool], selected: Option<usize>) -> Option<usize> {
    selected
        .filter(|index| disabled.get(*index) == Some(&false))
        .or_else(|| disabled.iter().position(|off| !off))
}

/// The opacity of a disabled lozenge's label.
const DISABLED_LABEL_OPACITY: f32 = 0.6;

impl RenderOnce for LozengeGroup {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let disabled: Rc<[bool]> = self.items.iter().map(|item| item.disabled).collect();
        let shared = Shared {
            id: self.id.clone(),
            tokens,
            selected: self.selected,
            stop: tab_stop(&disabled, self.selected),
            marking: chosen_colours(&tokens),
            count: self.items.len(),
            joined: self
                .joined
                .map(|size| size.resolve(tokens.controls.joined_lozenge)),
            mono: cx.theme().mono_font_family.clone(),
            focus: focus_handles(&self.id, &self.items, window, cx),
            disabled,
            on_select: self.on_select,
        };
        h_flex()
            .id(self.id)
            .test_support()
            .role(Role::RadioGroup)
            .aria_label(self.label)
            .flex_shrink_0()
            .when(self.joined.is_none(), |group| group.gap_1())
            .items_center()
            .children(
                self.items
                    .into_iter()
                    .enumerate()
                    .map(|(index, item)| shared.lozenge(index, item, window)),
            )
    }
}

/// One focus handle for each lozenge, kept across frames by its key.
fn focus_handles(
    id: &ElementId,
    items: &[Lozenge],
    window: &mut Window,
    cx: &mut App,
) -> Rc<[FocusHandle]> {
    items
        .iter()
        .map(|item| {
            window
                .use_keyed_state((id.clone(), item.key.clone()), cx, |_, cx| {
                    cx.focus_handle()
                })
                .read(cx)
                .clone()
        })
        .collect()
}

/// What every lozenge of one group draws from.
struct Shared {
    id: ElementId,
    tokens: Tokens,
    selected: Option<usize>,
    stop: Option<usize>,
    marking: Chosen,
    count: usize,
    joined: Option<JoinedLozenge>,
    mono: SharedString,
    disabled: Rc<[bool]>,
    focus: Rc<[FocusHandle]>,
    on_select: Option<SelectHandler>,
}

/// How one lozenge shows this frame.
struct ItemState {
    chosen: bool,
    handle: FocusHandle,
    ring: bool,
    toggled: Toggled,
    text: Hsla,
    glyph: Hsla,
    numeric: bool,
}

impl Shared {
    fn state(&self, index: usize, item: &Lozenge, window: &Window) -> ItemState {
        let chosen = self.selected == Some(index);
        let handle = self.focus[index].clone().tab_stop(self.stop == Some(index));
        let ring = handle.is_focused(window) && window.last_input_was_keyboard();
        let text = if chosen {
            self.marking.label
        } else if item.disabled {
            self.tokens.muted.opacity(DISABLED_LABEL_OPACITY)
        } else {
            self.tokens.fg
        };
        ItemState {
            chosen,
            handle,
            ring,
            toggled: if chosen {
                Toggled::True
            } else {
                Toggled::False
            },
            text,
            glyph: if chosen {
                self.marking.label
            } else {
                self.tokens.muted
            },
            numeric: item
                .count
                .as_ref()
                .is_some_and(|count| count.chars().all(|c| c.is_ascii_digit())),
        }
    }

    fn lozenge(&self, index: usize, item: Lozenge, window: &Window) -> impl IntoElement + use<> {
        let state = self.state(index, &item, window);
        let choose = choice_handler(self.on_select.clone(), index, state.chosen, item.disabled);
        let keys = key_handler(
            self.on_select.clone(),
            (index, self.selected),
            self.disabled.clone(),
            self.focus.clone(),
        );
        let marking = state.chosen.then_some(self.marking);
        let pill = h_flex()
            .id(ElementId::from((self.id.clone(), item.key.clone())))
            .test_support()
            .role(Role::RadioButton)
            .aria_label(item.label.clone())
            .aria_toggled(state.toggled)
            .aria_selected(state.chosen)
            .aria_position_in_set(index + 1)
            .aria_size_of_set(self.count)
            .track_focus(&state.handle)
            .map(|pill| pill_style(pill, marking, state.ring, item.disabled, &self.tokens))
            .when_some(self.joined, |pill, material| {
                style::join(pill, index, self.count, self.selected, material)
                    .when(!state.chosen, |pill| {
                        pill.bg(style::joined_glass(&self.tokens, material.glass))
                    })
            })
            .text_size(self.tokens.secondary_size())
            .text_color(state.text);
        self.content(pill, item, &state)
            .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
            .on_click(move |_, window, cx| choose(window, cx))
            .on_key_down(keys)
            .min_w_0()
    }

    /// The glyph, the label and the count.
    fn content<E: ParentElement>(&self, pill: E, item: Lozenge, state: &ItemState) -> E {
        let tokens = &self.tokens;
        let mono = self.mono.clone();
        let numeric = state.numeric;
        pill.children(item.icon.map(|icon| {
            Icon::from(icon)
                .xsmall()
                .flex_shrink_0()
                .text_color(state.glyph)
        }))
        .child(item.label)
        .children(item.count.map(|value| {
            div()
                .flex_shrink_0()
                .text_color(tokens.muted)
                .text_size(tokens.caption_size())
                .when(numeric, |mark| mark.font_family(mono))
                .child(value)
        }))
    }
}

/// What a click does: choose this lozenge unless it is chosen or disabled.
fn choice_handler(
    on_select: Option<SelectHandler>,
    index: usize,
    chosen: bool,
    disabled: bool,
) -> impl Fn(&mut Window, &mut App) {
    move |window, cx| {
        if let Some(handler) = on_select.as_ref().filter(|_| !chosen && !disabled) {
            handler(&index, window, cx);
        }
    }
}

/// The arrow keys choose and focus the next or previous lozenge; Space and
/// Enter choose the focused one.
fn key_handler(
    on_select: Option<SelectHandler>,
    (index, selected): (usize, Option<usize>),
    disabled: Rc<[bool]>,
    focus: Rc<[FocusHandle]>,
) -> impl Fn(&KeyDownEvent, &mut Window, &mut App) {
    move |event, window, cx| {
        let modifiers = &event.keystroke.modifiers;
        if modifiers.control || modifiers.alt || modifiers.platform || modifiers.shift {
            return;
        }
        let target = match event.keystroke.key.as_str() {
            "left" | "up" => step_choice(&disabled, index, -1),
            "right" | "down" => step_choice(&disabled, index, 1),
            "space" | "enter" => Some(index).filter(|index| !disabled[*index]),
            _ => return,
        };
        cx.stop_propagation();
        let Some(target) = target else {
            return;
        };
        focus[target].focus(window, cx);
        if let Some(handler) = on_select.as_ref().filter(|_| selected != Some(target)) {
            handler(&target, window, cx);
        }
    }
}

#[cfg(test)]
mod tests;
