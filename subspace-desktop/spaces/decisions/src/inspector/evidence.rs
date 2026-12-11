use gpui_kit::component::{Icon, Sizable as _, h_flex};
use gpui_kit::{
    AnyElement, App, Context, IntoElement as _, ParentElement as _, SharedString,
    StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use subspace_framework::core::text::safe_url;
use subspace_framework::dashboard::row_menu::MenuChat;
use subspace_framework::dashboard::{Tokens, links, rich, workspace};
use subspace_framework::lucide::IconName;

use crate::Decisions;
use crate::page::references;
use crate::peek::Evidence;

/// The evidence: where it came from, its reference, a link when it is a
/// safe address, and the excerpt. The page draws the same section.
pub(crate) fn evidence(
    evidence: &Evidence,
    scope: &'static str,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> AnyElement {
    let kind = evidence
        .kind
        .map(|kind| fact_line("Kind", kind, SharedString::from(kind), cx));
    let reference = evidence.reference.as_deref().map(|reference| {
        let value = match safe_url(reference) {
            Some(url) => wrapping_link(reference, url, scope, tokens),
            None => references::evidence_reference(reference, scope, cx),
        };
        fact_line("Reference", reference, value, cx)
    });
    let excerpt = evidence.excerpt.as_deref().map(|excerpt| {
        div().text_color(tokens.fg).child(rich::plain_text_with(
            SharedString::from(format!("decisions-{scope}-evidence-excerpt")),
            excerpt,
            MenuChat::Off,
        ))
    });
    workspace::section("Evidence", cx)
        .children(kind)
        .children(reference)
        .children(excerpt)
        .into_any_element()
}

/// An address that wraps within its column, as the reference's other
/// forms do, with the glyph that says it opens outside the app.
fn wrapping_link(reference: &str, url: String, scope: &'static str, tokens: &Tokens) -> AnyElement {
    h_flex()
        .w_full()
        .min_w_0()
        .items_start()
        .gap_1()
        // Sized to the address, shrinking to wrap it, so the glyph follows it.
        .child(div().min_w_0().child(links::external(
            SharedString::from(format!("decisions-{scope}-evidence-link")),
            reference.to_owned(),
            url,
            tokens,
        )))
        .child(
            Icon::from(IconName::ExternalLink)
                .xsmall()
                .flex_shrink_0()
                .text_color(tokens.accent),
        )
        .into_any_element()
}

/// One evidence fact, named "label: text" for assistive technology.
pub(super) fn fact_line(
    label: &'static str,
    text: &str,
    value: impl gpui_kit::IntoElement,
    cx: &App,
) -> AnyElement {
    workspace::fact(label, value, cx)
        .aria_label(format!("{label}: {text}"))
        .test_support()
        .into_any_element()
}
