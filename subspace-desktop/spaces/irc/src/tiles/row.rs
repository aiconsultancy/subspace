//! The tiles under a message: one for each reference this message owns
//! (see the module's rule), in reading order, wrapping.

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
    let mut owned = owned(entry.seq, refs, context);
    owned.retain(|found| match found {
        Ref::Issue(identifier) => !hub
            .as_ref()
            .is_some_and(|hub| hub.read(cx).issues.is_unavailable(identifier)),
        _ => true,
    });
    let tiles: Vec<_> = owned
        .iter()
        .filter_map(|found| tile(entry, found, context, cx))
        .collect();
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

/// The references of `refs` whose tile message `seq` keeps.
fn owned<'a>(seq: i64, refs: &'a [Ref], context: &RowContext) -> Vec<&'a Ref> {
    refs.iter()
        .filter(|found| context.tiles.shows(seq, found))
        .collect()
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
