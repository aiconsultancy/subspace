//! A pull request's tile under a message that mentions it. The temporary
//! loading slot becomes a tile when details arrive. An unavailable tile
//! leaves the inline reference and its tooltip in place.

use gpui_kit::component::Disableable as _;
use gpui_kit::{
    AnyElement, App, Div, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use subspace_framework::contracts::github::{PullRequestDetails, ResolutionState};
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::reference_card::{self, Treatment};

use super::compact::{self, number};
use crate::markup::{PrRef, Ref};
use crate::state::Entry;
use crate::transcript::RowContext;

/// The tile for `found` under `entry`.
pub(crate) fn slot(
    entry: &Entry,
    found: &PrRef,
    context: &RowContext,
    cx: &App,
) -> Option<AnyElement> {
    let hub = context.hub.upgrade();
    let state = hub
        .as_ref()
        .and_then(|hub| hub.read(cx).pull_requests.state(&found.key));
    match state {
        Some(ResolutionState::Available(details)) => {
            Some(available(entry, found, details, context, cx))
        }
        Some(ResolutionState::Pending) | None => Some(loading(entry, found, context, cx)),
        _ => None,
    }
}

fn available(
    entry: &Entry,
    found: &PrRef,
    details: &PullRequestDetails,
    context: &RowContext,
    cx: &App,
) -> AnyElement {
    let tokens = Tokens::current(cx);
    let id: SharedString = format!("irc-line:{}:pr-tile:{}", entry.seq, found.key).into();
    let reference = Ref::PullRequest(found.clone());
    let claim = context.claim.clone();
    let button = reference_card::tile_button(
        SharedString::from(format!("{id}:open")),
        compact::label(details),
        compact::tile(details, &tokens, cx),
    )
    .min_w_0()
    .on_click(move |_, window, cx| claim(&reference, window, cx));
    let surface = reference_card::surface(button, Treatment::Outline, &tokens, cx);
    crate::tiles::slot(hoverable(id, found, context, surface)).into_any_element()
}

/// Reserve a slot while the answering Space looks up the pull request.
fn loading(entry: &Entry, found: &PrRef, context: &RowContext, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    let content = crate::tiles::loading(number(&found.key), &tokens, cx);
    let id: SharedString = format!("irc-line:{}:pr-loading:{}", entry.seq, found.key).into();
    let label = super::tooltip::note(found.label(), None);
    let button =
        reference_card::tile_button(SharedString::from(format!("{id}:slot")), label, content)
            .min_w_0()
            .disabled(true);
    let surface = reference_card::surface(button, Treatment::Outline, &tokens, cx);
    crate::tiles::slot(hoverable(id, found, context, surface)).into_any_element()
}

/// A tile's surface with the reference's hover card or note.
fn hoverable(id: SharedString, found: &PrRef, context: &RowContext, surface: Div) -> AnyElement {
    let found = found.clone();
    let hub = context.hub.clone();
    div()
        .id(id)
        .test_support()
        .w_full()
        .min_w_0()
        .tooltip(move |window, cx| super::tooltip(&found, hub.clone(), window, cx))
        .child(surface)
        .into_any_element()
}
