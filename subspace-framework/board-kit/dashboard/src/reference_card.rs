//! Shared reference surfaces, composed from the native Button and Kit avatars.
use crate::{Tokens, Tone};
use gpui_kit::base::TestTextExt as _;
use gpui_kit::component::{
    Icon, Sizable as _, Size,
    avatar::Avatar,
    button::{Button, ButtonCustomVariant, ButtonRounded, ButtonVariants as _},
    h_flex,
};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, BoxShadow, Div, ElementId, IntoElement, ParentElement as _, SharedString, Styled, div, px,
    rems,
};
use subspace_lucide::SvgIcon;

const TINT: f32 = 0.12;
const EDGE_REM: f32 = 3. / crate::density::REFERENCE_REM;
const CARD_PAD_Y_REM: f32 = 10. / crate::density::REFERENCE_REM;
/// Every reference card's edge: wide enough to find against a busy transcript.
const CARD_EDGE_PX: f32 = 2.;
/// A hover card's lift, as (y offset, blur, spread) in pixels: shadcn/ui's
/// `shadow-lg` with its blur halved for GPUI, as Kit's own popover shadow is.
const LIFT_PX: [(f32, f32, f32); 2] = [(10., 7.5, -3.), (4., 3., -4.)];
const AVATAR_SCALE: f32 = 20. / 12.;
const CHIP_AVATAR_SCALE: f32 = 16. / 12.;

#[derive(Clone, Copy)]
pub enum Treatment {
    Outline,
    Accent(Tone),
    Chip,
}

/// An inline reference card, such as a tile under a message. It takes the
/// same surface and 2 px edge as a hover card ([`Tokens::card_surface`],
/// [`Tokens::card_edge`]) but no shadow: it sits in the transcript's flow,
/// not above it. Build the button with [`tile_button`] and keep all
/// activation and focus handling on it. The state edge is a separate sibling
/// so it cannot replace the focus border.
pub fn surface(button: Button, treatment: Treatment, tokens: &Tokens, cx: &App) -> Div {
    let button = tile(button, treatment, tokens, cx);
    state_edge(div().relative().min_w_0().child(button), treatment, tokens)
}

/// The native Button for an inline reference card ([`surface`]): an
/// [`action::card_button`](crate::action::card_button) without Kit's
/// outline. Kit draws an outline button's hovered and pressed border at 40%
/// of the variant's colour, so a tile's edge would fade while its hover card
/// shows. This one keeps the full [`Tokens::card_edge`].
pub fn tile_button(
    id: impl Into<ElementId>,
    name: impl Into<SharedString>,
    content: impl IntoElement,
) -> Button {
    crate::action::bounded_card(Button::new(id), name, content)
}

/// Kit draws a custom button's hovered and pressed border in the variant's
/// colour, not the caller's, so the variant carries the card's edge too.
fn tile(button: Button, treatment: Treatment, tokens: &Tokens, cx: &App) -> Button {
    let fill = tokens.card_surface();
    let variant = ButtonCustomVariant::new(cx)
        .color(tokens.card_edge())
        .foreground(tokens.fg)
        .hover(fill.blend(tokens.button_hover))
        .active(fill.blend(tokens.button_on))
        .shadow(false);
    let button = card(button.custom(variant), tokens);
    match treatment {
        Treatment::Outline => button
            .rounded(tokens.surface_radius)
            .py(rems(CARD_PAD_Y_REM)),
        Treatment::Accent(_) => button.rounded(ButtonRounded::None).py(rems(CARD_PAD_Y_REM)),
        Treatment::Chip => button.w_auto().rounded_full().px_2p5().py_1(),
    }
}

/// A passive reference card for a tooltip view: a hover card. It floats over
/// the transcript, which is drawn on the popover colour, so Kit's popover
/// surface and hairline ring would vanish into it. Instead it has the
/// reference card's surface and 2 px edge, set apart from both page colours
/// in every theme ([`Tokens::card_surface`], [`Tokens::card_edge`]), and
/// [`Tokens::card_shadow`].
/// The caller supplies non-interactive content and width. Chips stay
/// interactive and use [`surface`]; the chip arm only keeps the match total.
/// The unused `&App` keeps the published signature.
pub fn frame(content: impl IntoElement, treatment: Treatment, tokens: &Tokens, _: &App) -> Div {
    let frame = card(h_flex(), tokens)
        .relative()
        .min_w_0()
        .shadow(lift(tokens))
        .text_sm()
        .px_3()
        .py(rems(CARD_PAD_Y_REM))
        .child(content);
    let frame = match treatment {
        Treatment::Outline => frame.rounded(tokens.surface_radius),
        Treatment::Accent(_) => frame.rounded_none(),
        Treatment::Chip => frame.rounded_full().px_2p5().py_1(),
    };
    state_edge(frame, treatment, tokens)
}

/// Every reference card's surface, 2 px edge and text colour.
fn card<E: Styled>(element: E, tokens: &Tokens) -> E {
    element
        .bg(tokens.card_surface())
        .border(px(CARD_EDGE_PX))
        .border_color(tokens.card_edge())
        .text_color(tokens.fg)
}

fn lift(tokens: &Tokens) -> Vec<BoxShadow> {
    LIFT_PX
        .iter()
        .map(|&(y, blur, spread)| {
            BoxShadow::new(px(0.), px(y), tokens.card_shadow())
                .blur_radius(px(blur))
                .spread_radius(px(spread))
        })
        .collect()
}

fn state_edge(surface: Div, treatment: Treatment, tokens: &Tokens) -> Div {
    surface.when_some(
        match treatment {
            Treatment::Accent(tone) => Some(tone),
            _ => None,
        },
        |surface, tone| {
            surface.child(
                div()
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .left_0()
                    .w(rems(EDGE_REM))
                    .bg(tokens.tone(tone)),
            )
        },
    )
}

/// A semantic pill; the glyph preserves the meaning without colour.
pub fn pill(label: impl Into<SharedString>, glyph: SvgIcon, tone: Tone, tokens: &Tokens) -> Div {
    let label = label.into();
    h_flex()
        .gap_1()
        .px_2()
        .py_0p5()
        .rounded_full()
        .min_w_0()
        .bg(tokens.tone(tone).opacity(TINT))
        .text_color(tokens.tone(tone))
        .text_size(tokens.caption_size())
        .child(Icon::from(glyph).size(tokens.caption_size()))
        .child(
            div()
                .min_w_0()
                .text_ellipsis()
                .whitespace_nowrap()
                .child(label.clone().test_text(label)),
        )
}

/// Initials' text size as a share of the avatar's diameter. GPUI Kit sizes the
/// initials' box, not their text, for a custom `Size::Size`, so inherited text
/// would overflow and clip (a 16px chip avatar drew "AF" as "A!").
const INITIALS_SCALE: f32 = 0.45;

/// A human's initials or an agent's anchor. Size follows interface zoom.
pub fn avatar(name: &str, agent: bool, compact: bool, tokens: &Tokens) -> impl IntoElement {
    let size = if compact {
        CHIP_AVATAR_SCALE
    } else {
        AVATAR_SCALE
    };
    let diameter = tokens.secondary_size() * size;
    Avatar::new()
        .with_size(Size::Size(diameter))
        .text_size(diameter * INITIALS_SCALE)
        .rounded_full()
        .bg(tokens.accent.opacity(TINT))
        .text_color(tokens.accent)
        .map(|avatar| {
            if agent {
                avatar.placeholder(
                    Icon::from(subspace_lucide::IconName::Anchor)
                        .size(tokens.caption_size())
                        .text_color(tokens.accent),
                )
            } else {
                avatar.name(name.to_owned())
            }
        })
}

#[cfg(test)]
mod tests;
