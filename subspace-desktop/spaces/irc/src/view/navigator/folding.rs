use gpui_kit::SharedString;
use subspace_framework::dashboard::Group;

use crate::{Irc, rows};

/// Other starts folded. Fleet disclosures keep the state the person chose.
pub(super) fn apply(board: &mut Irc, layout: &rows::Layout) {
    let holding = holding_group(&layout.groups, board.list.selected());
    for group in &layout.groups {
        let key = &group.key;
        if layout
            .networks
            .get(key)
            .is_some_and(|network| rows::other_group_key(network) == *key)
            && board.seen_groups.insert(key.clone())
            && !board.list.is_folded(key)
        {
            board.list.toggle(key);
        }
    }
    unfold_selection(board, layout, holding);
}

fn unfold_selection(board: &mut Irc, layout: &rows::Layout, holding: Option<&SharedString>) {
    let moved = moved_into(board.selection_group.as_ref(), holding);
    if let Some(key) = moved.filter(|key| {
        board.list.is_folded(key)
            && layout
                .networks
                .get(*key)
                .is_some_and(|network| rows::other_group_key(network) != **key)
    }) {
        board.list.toggle(key);
    }
    board.selection_group = holding.cloned();
}

/// The group the selection has just moved into: `holding` when it differs
/// from `previous`, the group that held it at the last layout.
pub(super) fn moved_into<'a>(
    previous: Option<&SharedString>,
    holding: Option<&'a SharedString>,
) -> Option<&'a SharedString> {
    holding.filter(|holding| previous != Some(*holding))
}

/// The key of the group in `groups` that holds row `selected`.
pub(super) fn holding_group<'a>(
    groups: &'a [Group],
    selected: Option<&SharedString>,
) -> Option<&'a SharedString> {
    let selected = selected?;
    groups
        .iter()
        .find(|group| group.rows.iter().any(|row| &row.key == selected))
        .map(|group| &group.key)
}
