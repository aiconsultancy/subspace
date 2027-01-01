//! One selectable text view per transcript row. Kit numbers views in paint
//! order, so drag selections copy every body in reading order. Plain and
//! mIRC text becomes literal Markdown; colours become theme tints.

use std::ops::Range;
use std::sync::Arc;

use gpui_kit::base::{TextSelection, TextSelectionScopeId};
use gpui_kit::{AnyView, App, Hsla, SharedString, Window};
use subspace_framework::dashboard::{Tokens, Tone, rich};

use crate::markup::{self, Ref, Rendered};
use crate::transcript::Claim;
use subspace_irc_core::styled::{Colour, Styled};

pub(crate) mod look;
mod references;

pub(crate) use look::{Look, RefLook};

const MIRC_TINT: f32 = 0.16;

/// What a clickable range of message text opens.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Opens {
    Url(String),
    Ref(Ref),
    /// A chat upload's thumbnail under the text, by its key.
    Upload(String),
}

/// Clickable ranges in reading order, also used by transcript keyboard navigation.
pub(crate) fn targets(styled: &Styled, references: bool) -> Vec<(Range<usize>, Opens)> {
    let urls = styled
        .links
        .iter()
        .map(|(range, url)| (range.clone(), Opens::Url(url.clone())));
    let refs = styled
        .refs
        .iter()
        .filter(|_| references)
        .map(|(range, found)| (range.clone(), Opens::Ref(found.clone())));
    let mut targets: Vec<_> = urls.chain(refs).collect();
    targets.sort_by_key(|(range, _)| range.start);
    targets
}

pub(crate) type RefTooltip =
    Arc<dyn Fn(&Ref, &mut Window, &mut App) -> Option<AnyView> + Send + Sync>;

/// Markdown plugins are shared across threads. Resolve the UI-only scroll
/// handle from the board when the inline element is rendered.
pub(crate) struct ThreadLinks {
    pub board: gpui_kit::WeakEntity<crate::Irc>,
    pub first: std::sync::OnceLock<gpui_kit::FocusHandle>,
}

pub(crate) type ReplyLink = Arc<ThreadLinks>;

pub(crate) struct RefHandlers {
    pub reply_link: Option<ReplyLink>,
    pub open: Claim,
    /// The pointer has reached a reference, a moment before its tooltip.
    pub approach: Arc<dyn Fn(&Ref, &mut App) + Send + Sync>,
    pub tooltip: RefTooltip,
    /// The answered state a reference's chip shows.
    pub look: RefLook,
    pub styled: Option<Styled>,
}

impl RefHandlers {
    /// Lets what a tooltip shows be read before the tooltip is due.
    fn approached(&self, found: Opens) -> impl Fn(&bool, &mut Window, &mut App) + 'static {
        let approach = self.approach.clone();
        move |hovered, _, cx| {
            if let (true, Opens::Ref(found)) = (*hovered, &found) {
                approach(found, cx);
            }
        }
    }
}

/// `styled` as literal Markdown, with mIRC colours as tints.
pub(crate) fn literal(styled: &Styled, tokens: &Tokens) -> Rendered {
    let tint = |colour: Colour| {
        let tone = crate::style::tone(colour);
        tinted(tone).then(|| css_hex(tokens.tone(tone).opacity(MIRC_TINT)))
    };
    Rendered {
        markdown: markup::literal(styled, &tint),
        plain: styled.text.clone(),
        refs: Vec::new(),
    }
}

fn tinted(tone: Tone) -> bool {
    !matches!(tone, Tone::Fg | Tone::Strong)
}

fn css_hex(color: Hsla) -> String {
    format!("#{:08x}", u32::from(color.to_rgb()))
}

/// Retain a selected endpoint's native text state across row recycling.
pub(crate) fn virtual_row(
    text: rich::RichText,
    (scope, order): (TextSelectionScopeId, u64),
) -> rich::RichText {
    text.state_from(move |window, cx| TextSelection::retained_virtual_row(scope, order, window, cx))
        .native(move |view, _| view.virtual_selection_row(order))
}

/// One selectable view and the shared Copy menu. Literal references keep
/// their native styling and hover cards through Kit's inline plugin API.
pub(crate) fn prepared(
    id: SharedString,
    text: Rendered,
    tone: Tone,
    refs: Option<RefHandlers>,
    cx: &App,
) -> rich::RichText {
    let claim = refs.as_ref().map(|refs| refs.open.clone());
    let view = rich::rich_text_prepared(id, text.markdown, move |url, window, cx| {
        let found = claim.as_ref().zip(markup::parse_ref_url(url));
        found.is_some_and(|(claim, found)| {
            claim(&found, window, cx);
            true
        })
    });
    let view = match refs {
        Some(refs) => view.native(move |view, context| {
            view.plugin(references::References::new(refs).context(context))
        }),
        None => view,
    };
    let view = if tone == Tone::Fg {
        view
    } else {
        rich::tinted(view, Tokens::current(cx).tone(tone), cx)
    };
    view.copy_text(text.plain)
}

#[cfg(test)]
mod tests {
    use gpui_kit::hsla;
    use subspace_framework::dashboard::Tone;

    use super::{css_hex, tinted};

    #[test]
    fn tints_are_css_hex_with_alpha_and_skip_the_text_tones() {
        assert_eq!(css_hex(hsla(0., 1., 0.5, 0.5)), "#ff00007f");
        assert!(tinted(Tone::Red));
        assert!(!tinted(Tone::Fg) && !tinted(Tone::Strong));
    }
}
