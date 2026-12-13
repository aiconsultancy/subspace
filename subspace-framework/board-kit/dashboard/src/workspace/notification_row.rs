//! A two-line row for an inbox of notifications. The first line names the record and says when and whether it is
//! unread; the second gives the kind's glyph, the record's reference and the
//! service's one-line text. People show their coloured initials and agents a
//! quiet square glyph. Under the pointer, or while several rows are being
//! chosen, a check box takes the sender's place.

use std::rc::Rc;

use gpui_kit::component::{Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, ClickEvent, Div, ElementId, FontWeight, InteractiveElement as _, IntoElement,
    ParentElement as _, RenderOnce, Role, SharedString, StatefulInteractiveElement as _,
    Styled as _, TestSupportExt as _, Window, div, px,
};
use subspace_lucide::SvgIcon;

mod lead;

use self::lead::Lead;
pub use self::lead::{Sender, notification_sender};
use super::row_parts::{ClickHandler, MenuBuilder, fill, with_menu};
use super::text_edge;
use crate::row_menu::GroupedMenu;
use crate::tokens::Tokens;

/// The unread dot's side.
const DOT_PX: f32 = 8.;
/// The space above and below the two lines.
const PAD_Y_PX: f32 = 8.;
/// The space between the sender's slot and the text.
const GAP_PX: f32 = 10.;
/// The time's least width, in multiples of the caption size, so "09:41"
/// and "28 Nov" line up.
const TIME_WIDTH: f32 = 3.7;

/// One notification in an inbox list. Build it with [`NotificationRow::new`];
/// the board decides what a click does, including Shift and Command clicks
/// and double clicks, which it reads from the event.
#[derive(IntoElement)]
pub struct NotificationRow {
    key: SharedString,
    title: SharedString,
    label: SharedString,
    sender: Option<Sender>,
    time: SharedString,
    unread: bool,
    kind: Option<(SvgIcon, bool)>,
    reference: SharedString,
    body: SharedString,
    selected: bool,
    focused: bool,
    checking: bool,
    on_click: Option<ClickHandler>,
    on_check: Option<ClickHandler>,
    on_menu_select: Option<ClickHandler>,
    menu: Option<MenuBuilder>,
}

// qual:allow(dry, boilerplate) reason: "A RenderOnce row's fluent setters are its public API; a generated builder would not keep the IntoElement derive and the shared row parts it renders with."
impl NotificationRow {
    /// A row keyed by `key`, which must be unique in its list, for the
    /// record titled `title`. `title` is also its accessible name until
    /// [`Self::accessible_label`] gives a fuller one.
    pub fn new(key: impl Into<SharedString>, title: impl Into<SharedString>) -> Self {
        let title = title.into();
        Self {
            key: key.into(),
            label: title.clone(),
            title,
            sender: None,
            time: SharedString::default(),
            unread: false,
            kind: None,
            reference: SharedString::default(),
            body: SharedString::default(),
            selected: false,
            focused: false,
            checking: false,
            on_click: None,
            on_check: None,
            on_menu_select: None,
            menu: None,
        }
    }

    pub fn sender(mut self, sender: Sender) -> Self {
        self.sender = Some(sender);
        self
    }

    /// When it arrived, as short as "09:41" or "28 Nov".
    pub fn time(mut self, time: impl Into<SharedString>) -> Self {
        self.time = time.into();
        self
    }

    /// An unread row's title is strong and an accent dot follows its time.
    pub fn unread(mut self, unread: bool) -> Self {
        self.unread = unread;
        self
    }

    /// The kind's glyph, in the accent when `emphasis` holds, as for a
    /// mention or an assignment.
    pub fn kind(mut self, glyph: impl Into<SvgIcon>, emphasis: bool) -> Self {
        self.kind = Some((glyph.into(), emphasis));
        self
    }

    /// The record's reference, such as an issue's identifier, in monospace.
    pub fn reference(mut self, reference: impl Into<SharedString>) -> Self {
        self.reference = reference.into();
        self
    }

    /// The service's one-line text, such as "Grace commented on an issue you
    /// follow."
    pub fn body(mut self, body: impl Into<SharedString>) -> Self {
        self.body = body.into();
        self
    }

    /// The selection fill.
    pub fn selected(mut self, selected: bool) -> Self {
        self.selected = selected;
        self
    }

    /// The accent ring of the keyboard's row, while the list has focus.
    pub fn focused(mut self, focused: bool) -> Self {
        self.focused = focused;
        self
    }

    /// Several rows are being chosen: every row shows its check box, ticked
    /// when the row is selected, in place of the sender.
    pub fn checking(mut self, checking: bool) -> Self {
        self.checking = checking;
        self
    }

    pub fn accessible_label(mut self, label: impl Into<SharedString>) -> Self {
        self.label = label.into();
        self
    }

    pub fn on_click(
        mut self,
        handler: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.on_click = Some(Rc::new(handler));
        self
    }

    /// A click on the check box, which adds the row to the selection or
    /// takes it out.
    pub fn on_check(
        mut self,
        handler: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.on_check = Some(Rc::new(handler));
        self
    }

    /// What opening the menu on a row that is not selected does first, so
    /// the menu acts on that row: select it, without what a click also
    /// does, such as marking it read.
    pub fn on_menu_select(mut self, handler: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.on_menu_select = Some(Rc::new(move |_, window, cx| handler(window, cx)));
        self
    }

    /// The row's context menu, built as it opens. Opening it on a row that
    /// is not selected first runs [`Self::on_menu_select`].
    pub fn menu(mut self, build: impl Fn(&mut Window, &mut App) -> GroupedMenu + 'static) -> Self {
        self.menu = Some(Rc::new(build));
        self
    }

    fn first_line(&self, tokens: &Tokens) -> Div {
        h_flex()
            .min_w_0()
            .gap_2()
            .child(
                one_line(self.title.clone())
                    .flex_1()
                    .text_size(tokens.row_font)
                    .text_color(if self.unread {
                        tokens.fg_strong
                    } else {
                        tokens.fg
                    })
                    .when(self.unread, |title| title.font_weight(FontWeight::SEMIBOLD)),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .min_w(tokens.caption_size() * TIME_WIDTH)
                    .text_right()
                    .text_size(tokens.caption_size())
                    .text_color(tokens.muted)
                    .child(self.time.clone()),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .size(px(DOT_PX))
                    .rounded_full()
                    .when(self.unread, |dot| dot.bg(tokens.accent)),
            )
    }

    fn second_line(&self, mono: SharedString, tokens: &Tokens) -> Div {
        h_flex()
            .min_w_0()
            .gap_1p5()
            .text_size(tokens.secondary_size())
            .text_color(tokens.muted)
            .children(self.kind.map(|(glyph, emphasis)| {
                Icon::from(glyph)
                    .xsmall()
                    .flex_shrink_0()
                    .text_color(if emphasis {
                        tokens.accent
                    } else {
                        tokens.muted
                    })
            }))
            .when(!self.reference.is_empty(), |line| {
                line.child(
                    div()
                        .flex_shrink_0()
                        .font_family(mono)
                        .text_size(tokens.caption_size())
                        .child(self.reference.clone()),
                )
            })
            .child(one_line(self.body.clone()).flex_1())
    }
}

impl RenderOnce for NotificationRow {
    fn render(self, _window: &mut Window, cx: &mut App) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let group = SharedString::from(format!("notification-row:{}", self.key));
        let mono = gpui_kit::component::ActiveTheme::theme(cx)
            .mono_font_family
            .clone();
        let row = h_flex()
            .id(ElementId::Name(self.key.clone()))
            .test_support()
            .group(group.clone())
            .role(Role::ListItem)
            .aria_label(self.label.clone())
            .aria_selected(self.selected)
            .relative()
            .w_full()
            .flex_shrink_0()
            .gap(px(GAP_PX))
            .px(text_edge(&tokens))
            .py(px(PAD_Y_PX))
            .child(fill(group.clone(), self.selected, self.focused, &tokens))
            .child(
                Lead {
                    key: &self.key,
                    sender: self.sender.as_ref(),
                    checking: self.checking,
                    selected: self.selected,
                    on_check: self.on_check.clone(),
                }
                .render(&group, &tokens),
            )
            .child(
                v_flex()
                    .relative()
                    .flex_1()
                    .min_w_0()
                    .gap_0p5()
                    .child(self.first_line(&tokens))
                    .child(self.second_line(mono, &tokens)),
            )
            .when_some(self.on_click.clone(), |row, on_click| {
                row.on_click(move |event, window, cx| on_click(event, window, cx))
            });
        // The selected row is already the one its menu acts on.
        let select = self.on_menu_select.filter(|_| !self.selected);
        with_menu(row, self.menu, select)
    }
}

fn one_line(text: SharedString) -> Div {
    div()
        .min_w_0()
        .overflow_hidden()
        .whitespace_nowrap()
        .text_ellipsis()
        .child(text)
}
