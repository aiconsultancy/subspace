//! A reference card's colours. Reference cards (issue, pull request, decision
//! and document tiles and hover cards) sit on or float over both page
//! colours, the window's `bg` and the `surface` that transcripts and panels
//! are drawn on, so their surface and edge are set apart from both in every
//! theme. A hover card also casts [`Tokens::card_shadow`].

use gpui_kit::Hsla;

use super::{OPAQUE_ALPHA, Tokens};

/// How far a card's surface moves from the page toward the text colour.
/// Kept small: a further step costs secondary text its contrast.
const SURFACE_STEP: f32 = 0.05;
/// How far a card's edge moves from the theme's border toward the text colour.
const EDGE_STEP: f32 = 0.4;

impl Tokens {
    /// A reference card's surface: whichever page colour is nearer the text,
    /// moved a step further toward it. That is lighter than both page colours
    /// in a dark theme and a shade darker than both in a light one. It is
    /// opaque, so the transcript never shows through a hover card.
    pub fn card_surface(&self) -> Hsla {
        let distance = |color: Hsla| (color.l - self.fg.l).abs();
        let nearer = if distance(self.bg) < distance(self.surface) {
            self.bg
        } else {
            self.surface
        };
        nearer
            .blend(self.fg.opacity(SURFACE_STEP))
            .alpha(OPAQUE_ALPHA)
    }

    /// A reference card's edge: the theme's border over the card's surface, moved
    /// toward the text colour, so it shows even where the border matches the
    /// background. It never takes a state's tone, which is grey for some.
    pub fn card_edge(&self) -> Hsla {
        self.card_surface()
            .blend(self.line)
            .blend(self.fg.opacity(EDGE_STEP))
    }

    /// The shadow under a hover card: the theme's lifting shadow, the one
    /// under the navigation capsule, at full strength.
    pub fn card_shadow(&self) -> Hsla {
        self.glass_shadow
    }
}

#[cfg(test)]
mod tests {
    use super::Tokens;
    use crate::contrast::ratio_over;
    use gpui_kit::{Hsla, rgb, rgba};

    /// The least contrast the edge keeps against the card and the page.
    const EDGE_CONTRAST: f64 = 2.;

    fn contrast(first: Hsla, second: Hsla) -> f64 {
        ratio_over(first.into(), second.into())
    }

    fn light() -> Tokens {
        let color = |hex: u32| Hsla::from(rgb(hex));
        // A light theme whose border, page and popover are all white.
        Tokens {
            bg: color(0xffffff),
            surface: color(0xffffff),
            line: color(0xffffff),
            fg: color(0x1d1d1f),
            ..Tokens::one_dark()
        }
    }

    #[test]
    fn a_dark_theme_raises_the_card_above_both_page_colours() {
        let tokens = Tokens::one_dark();
        let card = tokens.card_surface();
        assert!(card.l > tokens.bg.l && card.l > tokens.surface.l);
        for page in [tokens.bg, tokens.surface, card] {
            assert!(contrast(tokens.card_edge(), page) >= EDGE_CONTRAST);
        }
    }

    #[test]
    fn a_light_theme_shades_the_card_and_still_draws_its_edge() {
        let tokens = light();
        let card = tokens.card_surface();
        assert!(card.l < tokens.bg.l);
        assert!(contrast(card, tokens.bg) > 1.05);
        for page in [tokens.bg, card] {
            assert!(contrast(tokens.card_edge(), page) >= EDGE_CONTRAST);
        }
    }

    #[test]
    fn a_translucent_page_still_gives_an_opaque_card() {
        let tokens = Tokens {
            bg: Hsla::from(rgba(0x10111544)),
            surface: Hsla::from(rgba(0x15171b44)),
            ..Tokens::one_dark()
        };
        assert_eq!(tokens.card_surface().a, 1.);
        assert_eq!(tokens.card_edge().a, 1.);
    }
}
