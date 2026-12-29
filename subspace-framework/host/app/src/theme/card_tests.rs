//! Every bundled theme sets a reference card apart from both colours it sits
//! on or floats over: the window background and the popover-coloured surface
//! that transcripts and panels are drawn on.

use gpui_kit::component::ThemeSet;
use gpui_kit::{Hsla, TestAppContext};
use subspace_dashboard::Tokens;
use subspace_dashboard::contrast::ratio_over;

use super::loader::ThemeChoices;
use super::preview_tests::init_app_full;
use super::{FontChoices, SUBSPACE_THEMES, apply_document, initialize};

/// The least contrast the card's edge keeps against either page colour.
const EDGE_ON_PAGE: f64 = 2.;
/// The least contrast the card's edge keeps against the card itself.
const EDGE_ON_CARD: f64 = 1.85;
/// The least contrast the card's surface keeps against either page colour.
const CARD_ON_PAGE: f64 = 1.04;
/// WCAG AA for the card's small secondary text, kept in Subspace's own themes.
const SECONDARY_TEXT: f64 = 4.5;

/// One pair below its minimum: the theme, the pair and its ratio.
type Failure = (String, &'static str, f64);

fn contrast(first: Hsla, second: Hsla) -> f64 {
    ratio_over(first.into(), second.into())
}

fn subspace_theme_names() -> Vec<String> {
    SUBSPACE_THEMES
        .iter()
        .flat_map(|(_, content)| {
            serde_json::from_str::<ThemeSet>(content)
                .expect("bundled themes parse")
                .themes
        })
        .map(|config| config.name.to_string())
        .collect()
}

fn shortfalls(name: &str, own: bool, tokens: &Tokens) -> Vec<Failure> {
    let card = tokens.card_surface();
    let edge = tokens.card_edge();
    let muted = own.then_some((
        "muted text on card",
        contrast(tokens.muted, card),
        SECONDARY_TEXT,
    ));
    [
        ("edge on card", contrast(edge, card), EDGE_ON_CARD),
        (
            "edge on background",
            contrast(edge, tokens.bg),
            EDGE_ON_PAGE,
        ),
        (
            "edge on surface",
            contrast(edge, tokens.surface),
            EDGE_ON_PAGE,
        ),
        (
            "card on background",
            contrast(card, tokens.bg),
            CARD_ON_PAGE,
        ),
        (
            "card on surface",
            contrast(card, tokens.surface),
            CARD_ON_PAGE,
        ),
    ]
    .into_iter()
    .chain(muted)
    .filter(|(_, ratio, minimum)| ratio < minimum)
    .map(|(what, ratio, _)| (name.to_owned(), what, ratio))
    .collect()
}

#[gpui_kit::test]
fn every_bundled_theme_sets_the_reference_card_apart(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    cx.update(|cx| {
        init_app_full(cx, root.path(), root.path().join("state.json"));
        initialize(cx);
        let own = subspace_theme_names();
        let documents = cx.global::<ThemeChoices>().documents.clone();
        assert!(!documents.is_empty());
        let failures: Vec<Failure> = documents
            .iter()
            .flat_map(|(name, document)| {
                apply_document(document, &FontChoices::default(), cx).unwrap();
                shortfalls(name, own.contains(name), &Tokens::current(cx))
            })
            .collect();
        assert!(failures.is_empty(), "{failures:#?}");
    });
}
