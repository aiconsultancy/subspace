//! Fixed-height notification rows in the Comms inbox.

use std::ops::Range;
use std::rc::Rc;

use chrono::Local;
use gpui_kit::component::button::{ButtonCustomVariant, ButtonVariants as _};
use gpui_kit::component::{ActiveTheme as _, Icon, Selectable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, Div, FontWeight, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, StatefulInteractiveElement as _, Styled as _,
    TestSupportExt as _, WeakEntity, div, uniform_list,
};
use subspace_framework::dashboard::action::row_button;
use subspace_framework::dashboard::panel::IconName;
use subspace_framework::dashboard::{Tokens, badge, truncated::TOOLTIP_DELAY, workspace};

use super::{open, preview};
use crate::Irc;
use crate::comms::Summary;

/// Height as a multiple of the theme's one-line list row.
const ROW_HEIGHT: f32 = 3.;
/// Widths in multiples of the caption font, for dates like "28 Nov" and
/// counts up to "99+".
const DATE_WIDTH: f32 = 4.5;
const COUNT_WIDTH: f32 = 2.;
const UNREAD_TINT: f32 = 0.26;

use crate::hub::attention::Request;
pub(super) fn draw(rows: Vec<Rc<Summary>>, requests: Vec<Request>, board: &Irc) -> AnyElement {
    let owner = board.me.clone();
    let selected = board.comms.selected.clone();
    uniform_list(
        "irc-comms-rows",
        rows.len() + requests.len(),
        move |range: Range<usize>, _, cx| {
            range
                .map(|index| {
                    if let Some(request) = requests.get(index) {
                        return request_row(request, &owner, cx);
                    }
                    let row = &rows[index - requests.len()];
                    summary(
                        Rc::clone(row),
                        selected.as_ref() == Some(&row.key),
                        &owner,
                        cx,
                    )
                })
                .collect::<Vec<_>>()
        },
    )
    .track_scroll(&board.comms.scroll)
    .size_full()
    .into_any_element()
}

fn request_row(request: &Request, owner: &WeakEntity<Irc>, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    let action = &request.action;
    let label = if action.urgent { "Urgent" } else { "Needs you" };
    let name = format!("{label} · {} · {}", action.reference, action.title);
    let content = v_flex()
        .gap_1()
        .min_w_0()
        .w_full()
        .child(one_line(format!("{label} · {}", action.reference)).text_color(tokens.accent))
        .child(
            one_line(action.title.clone())
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong),
        );
    let owner = owner.clone();
    let request = request.clone();
    row_button(
        format!("irc-request:{}:{}", request.fleet, action.id),
        name,
        content,
    )
    .h(tokens.row_height * ROW_HEIGHT)
    .px(workspace::text_edge(&tokens))
    .when(request.unread, |button| {
        button.custom(unread_variant(&tokens, cx))
    })
    .on_click(move |_, _, cx| {
        _ = owner.update(cx, |board, cx| request.open(board, cx));
    })
    .into_any_element()
}

fn summary(row: Rc<Summary>, selected: bool, owner: &WeakEntity<Irc>, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    let channel = crate::rows::title(&row.key.buffer);
    let unread = row.unread();
    let mention = if row.unread_mention() {
        ", mention"
    } else {
        ""
    };
    let name = format!(
        "{channel}, {}, {}, {unread} unread{mention}",
        row.author, row.subject
    );
    let key = row.key.clone();
    let owner = owner.clone();
    let preview_owner = owner.clone();
    let id = format!("irc-comms:{}:{}", row.key.buffer.network.0, row.key.root);
    let button = row_button(id.clone(), name, content(&row, channel, &tokens, cx))
        .h(tokens.row_height * ROW_HEIGHT)
        .px(workspace::text_edge(&tokens))
        .selected(selected)
        .when(selected && unread == 0, |button| button.bg(tokens.hair))
        .when(unread > 0, |button| {
            button.custom(unread_variant(&tokens, cx))
        })
        .on_click(move |_, window, cx| {
            _ = owner.update(cx, |board, cx| open(board, &key, window, cx));
        });
    div()
        .id(format!("{id}:preview"))
        .test_support()
        .hoverable_tooltip(move |window, cx| preview::tooltip(&row, &preview_owner, window, cx))
        .tooltip_show_delay(TOOLTIP_DELAY)
        .child(button)
        .into_any_element()
}

fn unread_variant(tokens: &Tokens, cx: &App) -> ButtonCustomVariant {
    let fill = tokens.pane.blend(tokens.accent.opacity(UNREAD_TINT));
    ButtonCustomVariant::new(cx)
        .color(fill)
        .foreground(tokens.fg)
        .hover(fill.blend(tokens.button_hover))
        .active(fill.blend(tokens.button_on))
}

fn content(row: &Summary, channel: &str, tokens: &Tokens, cx: &App) -> Div {
    let excerpt = if row.author.is_empty() {
        row.preview.clone()
    } else if row.subject == row.preview {
        row.author.clone()
    } else {
        format!("{} · {}", row.author, row.preview)
    };
    v_flex()
        .w_full()
        .min_w_0()
        .gap_1()
        .child(
            h_flex()
                .gap_2()
                .text_size(tokens.caption_size())
                .text_color(tokens.muted)
                .child(
                    Icon::from(if row.mentions {
                        IconName::AtSign
                    } else {
                        IconName::Reply
                    })
                    .xsmall(),
                )
                .child(one_line(channel.to_owned()).flex_1())
                .child(activity(row, tokens, cx)),
        )
        .child(
            one_line(row.subject.clone())
                .text_size(tokens.row_font)
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong),
        )
        .child(
            one_line(excerpt)
                .text_size(tokens.secondary_size())
                .text_color(tokens.muted),
        )
}

fn activity(row: &Summary, tokens: &Tokens, cx: &App) -> Div {
    let at = row.time.with_timezone(&Local);
    let when = if at.date_naive() == Local::now().date_naive() {
        at.format("%H:%M").to_string()
    } else {
        at.format("%-d %b").to_string()
    };
    h_flex()
        .flex_shrink_0()
        .gap_2()
        .child(
            div()
                .id("irc-comms-time")
                .test_support()
                .w(tokens.caption_size() * DATE_WIDTH)
                .text_right()
                .child(when),
        )
        .child(unread_count(row, tokens, cx))
}

fn unread_count(row: &Summary, tokens: &Tokens, cx: &App) -> Div {
    let count = match row.unread() {
        0 => SharedString::default(),
        n => badge::count_label(n),
    };
    h_flex()
        .gap_1()
        .child(
            div()
                .w(tokens.caption_size())
                .text_color(tokens.red)
                .font_weight(FontWeight::BOLD)
                .child(if row.unread_mention() { "@" } else { "" }),
        )
        .child(
            div()
                .id("irc-comms-count")
                .test_support()
                .w(tokens.caption_size() * COUNT_WIDTH)
                .text_right()
                .font_family(cx.theme().mono_font_family.clone())
                .text_color(tokens.accent)
                .child(count),
        )
}

fn one_line(text: String) -> Div {
    div()
        .min_w_0()
        .overflow_hidden()
        .whitespace_nowrap()
        .text_ellipsis()
        .child(text)
}
