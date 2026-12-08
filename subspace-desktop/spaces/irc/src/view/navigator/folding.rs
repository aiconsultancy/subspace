use gpui_kit::SharedString;
use subspace_framework::dashboard::Group;

use crate::{Irc, rows};

/// Other and off-fleet groups start folded, unless they hold the current row.
/// Picking a fleet expands its group so its channels are ready to browse.
pub(super) fn apply(board: &mut Irc, layout: &rows::Layout, selected: Option<&str>) {
    let holding = holding_group(&layout.groups, board.list.selected());
    let fleet_changed = board.navigator_fleet.as_deref() != selected;
    for group in &layout.groups {
        let key = &group.key;
        let new = board.seen_groups.insert(key.clone());
        let on_fleet = selected.is_some() && layout.fleets.get(key).map(String::as_str) == selected;
        let folded = board.list.is_folded(key);
        if (new && !folded && starts_folded(layout, key, holding, selected))
            || (fleet_changed && on_fleet && folded)
        {
            board.list.toggle(key);
        }
    }
    board.navigator_fleet = selected.map(str::to_owned);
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

fn starts_folded(
    layout: &rows::Layout,
    key: &SharedString,
    holding: Option<&SharedString>,
    selected: Option<&str>,
) -> bool {
    let single_fleet = layout.networks.get(key).is_some_and(|network| {
        layout
            .networks
            .contains_key(&rows::other_group_key(network))
    });
    let other = layout
        .networks
        .get(key)
        .is_some_and(|network| rows::other_group_key(network) == *key);
    let off_fleet = !single_fleet
        && layout
            .fleets
            .get(key)
            .is_some_and(|fleet| selected.is_some_and(|selected| selected != fleet));
    other || (off_fleet && holding != Some(key))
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
