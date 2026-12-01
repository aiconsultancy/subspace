//! Apply live changes in the gateway's snapshot order, retaining whole families.

use std::collections::{HashMap, HashSet};

use super::super::{ActivityEntry, ActivityTurn, TurnStatus, TurnSummary};

const MAX_ROOT_TURNS: usize = 16;

pub(super) fn upsert_turn(turns: &mut Vec<ActivityTurn>, summary: TurnSummary) -> bool {
    if let Some(turn) = turns.iter_mut().find(|turn| turn.summary.id == summary.id) {
        if summary.seq >= turn.summary.seq {
            turn.summary = summary;
        }
    } else {
        let index = turns.partition_point(|turn| turn.summary.started_at <= summary.started_at);
        turns.insert(
            index,
            ActivityTurn {
                summary,
                items: Vec::new(),
            },
        );
    }

    let removed = expired_families(turns);
    turns.retain(|turn| !removed.contains(&turn.summary.id));
    true
}

fn expired_families(turns: &[ActivityTurn]) -> HashSet<String> {
    let mut families = HashMap::new();
    let mut roots = Vec::new();
    let mut running = HashSet::new();
    for turn in turns {
        let summary = &turn.summary;
        let id = summary.id.as_str();
        let parent = summary
            .session
            .as_ref()
            .and_then(|session| session.parent.as_ref());
        let root = parent.and_then(|parent| families.get(parent.turn_id.as_str()).copied());
        if root.is_none() {
            roots.push(id);
        }
        let root = root.unwrap_or(id);
        families.insert(id, root);
        if summary.status == TurnStatus::Running {
            running.insert(root);
        }
    }
    let excess = roots.len().saturating_sub(MAX_ROOT_TURNS);
    let expired: HashSet<_> = roots
        .into_iter()
        .filter(|root| !running.contains(root))
        .take(excess)
        .collect();
    families
        .into_iter()
        .filter(|(_, root)| expired.contains(root))
        .map(|(id, _)| id.to_owned())
        .collect()
}

pub(super) fn upsert_item(turns: &mut [ActivityTurn], turn: &str, item: ActivityEntry) -> bool {
    let Some(turn) = turns.iter_mut().find(|held| held.summary.id == turn) else {
        return false;
    };
    let id = &item.base().id;
    if let Some(held) = turn.items.iter_mut().find(|held| held.base().id == *id) {
        if item.base().seq >= held.base().seq {
            *held = item;
        }
    } else {
        let index = ordinal(id)
            .and_then(|position| {
                turn.items
                    .iter()
                    .position(|held| ordinal(&held.base().id).is_some_and(|other| other > position))
            })
            .unwrap_or(turn.items.len());
        turn.items.insert(index, item);
    }
    true
}

fn ordinal(id: &str) -> Option<u64> {
    id.strip_prefix('i')?.parse().ok()
}
