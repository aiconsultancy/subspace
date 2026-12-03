//! The tiles under a message, in reading order and wrapping.
//! Pull requests are deduplicated within the message.

use gpui_kit::component::h_flex;
use gpui_kit::{AnyElement, App, IntoElement as _, ParentElement as _, Styled as _};

use crate::markup::Ref;
use crate::state::Entry;
use crate::transcript::RowContext;

/// The tile row of `entry`, whose text names `refs` (its tile
/// candidates); `None` when it owns none of them.
pub(crate) fn row(
    entry: &Entry,
    refs: &[Ref],
    context: &RowContext,
    cx: &App,
) -> Option<AnyElement> {
    let hub = context.hub.upgrade();
    let shown = refs.iter().filter(|found| match found {
        Ref::PullRequest(_) => true,
        Ref::Issue(identifier) => {
            context.tiles.shows(entry.seq, found)
                && !hub
                    .as_ref()
                    .is_some_and(|hub| hub.read(cx).issues.is_unavailable(identifier))
        }
        _ => context.tiles.shows(entry.seq, found),
    });
    render(
        shown
            .filter_map(|found| tile(entry, found, context, cx))
            .collect(),
    )
}

pub(crate) fn pull_request_row(
    entry: &Entry,
    refs: &[Ref],
    context: &RowContext,
    cx: &App,
) -> Option<AnyElement> {
    let tiles = refs
        .iter()
        .filter_map(|found| match found {
            Ref::PullRequest(pr) => crate::pull_requests::slot(entry, pr, context, cx),
            _ => None,
        })
        .collect();
    render(tiles)
}

fn render(tiles: Vec<AnyElement>) -> Option<AnyElement> {
    if tiles.is_empty() {
        return None;
    }
    Some(
        h_flex()
            .w_full()
            .min_w_0()
            .mt_1()
            .gap_2()
            .items_start()
            .flex_wrap()
            .children(tiles)
            .into_any_element(),
    )
}

fn tile(entry: &Entry, found: &Ref, context: &RowContext, cx: &App) -> Option<AnyElement> {
    match found {
        Ref::Issue(identifier) => Some(crate::issues::slot(entry, identifier, context, cx)),
        Ref::PullRequest(found) => crate::pull_requests::slot(entry, found, context, cx),
        Ref::Document(link) => {
            let claim = context.claim.clone();
            let id = format!("irc-line:{}:document-tile:{}", entry.seq, link.label());
            Some(subspace_api_client::documents::previews::tile(
                id,
                link.clone(),
                move |link, window, cx| claim(&Ref::Document(link.clone()), window, cx),
            ))
        }
        Ref::Channel(_) | Ref::Nick(_) | Ref::Decision(_) | Ref::Thread(..) => None,
    }
}
