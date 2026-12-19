//! Pure geometric placement pass for Captains, Crew, and recursive inline
//! sub-agent / nested sub-session mini-node trees.

use std::collections::HashMap;

use crate::layout::{
    EdgeColors, HALF, HORIZONTAL_GAP, MAX_SUB_DEPTH, MINI_HEIGHT, MINI_WIDTH, NODE_HEIGHT,
    NODE_WIDTH, SUBSESSION_WIDTH,
};
use crate::model::AgentRole;
use crate::records::SessionRecord;

const GROUP_GAP_FACTOR: f32 = 1.2;
pub(crate) const MINI_GAP_X: f32 = 20.0;
pub(crate) const MINI_GAP_Y: f32 = 8.0;

#[derive(Clone, Copy)]
pub(crate) struct TierContext<'a> {
    pub show_subagents: bool,
    pub thread_filter: Option<&'a str>,
    pub colors: EdgeColors,
}

pub(crate) struct MeasuredMini<'a> {
    pub parent_id: &'a str,
    pub session: &'a SessionRecord,
    pub child_indices: Vec<usize>,
    pub own_width: f32,
    pub subtree_width: f32,
    pub subtree_height: f32,
}

#[derive(Default)]
pub(crate) struct MiniForest<'a> {
    pub nodes: Vec<MeasuredMini<'a>>,
    pub root_indices: Vec<usize>,
    pub extra_width: f32,
    pub total_height: f32,
}

pub(crate) struct PlacedUnit<'a> {
    pub session: &'a SessionRecord,
    pub x: f32,
    pub has_children: bool,
    pub sub_forest: MiniForest<'a>,
}

pub(crate) struct TierGeometry<'a> {
    pub captains: Vec<PlacedUnit<'a>>,
    pub crew: Vec<PlacedUnit<'a>>,
    pub total_width: f32,
    pub captain_extra_height: f32,
}

/// Measure all visible sub-agents and nested sub-sessions rooted at `session`.
pub(crate) fn measure_mini_forest<'a>(
    session: &'a SessionRecord,
    ctx: TierContext<'_>,
) -> MiniForest<'a> {
    let arena = collect_mini_arena(session, ctx.show_subagents, ctx.thread_filter);
    finalize_mini_forest(arena)
}

pub(crate) fn compute_tier_geometry<'a>(
    captains: &[&'a SessionRecord],
    crew: &[&'a SessionRecord],
    ctx: TierContext<'_>,
) -> TierGeometry<'a> {
    let (crew_by_captain, orphan_crew) = partition_crew(captains, crew);
    let mut sub_map = collect_sub_map(captains, crew, ctx);
    let mut state = PlacementState::default();
    place_captain_groups(captains, &crew_by_captain, &mut sub_map, &mut state);
    place_orphan_crew(&orphan_crew, &mut sub_map, &mut state);
    finalize_geometry(state)
}

#[derive(Default)]
struct PlacementState<'a> {
    captains: Vec<PlacedUnit<'a>>,
    crew: Vec<PlacedUnit<'a>>,
    cursor_x: f32,
    captain_extra_height: f32,
}

fn collect_mini_arena<'a>(
    root: &'a SessionRecord,
    show_subagents: bool,
    thread_filter: Option<&str>,
) -> MiniForest<'a> {
    let mut forest = MiniForest::default();
    if !show_subagents {
        return forest;
    }
    let mut queue: Vec<(&'a SessionRecord, Option<usize>, usize)> = vec![(root, None, 0)];
    let mut cursor = 0;
    while cursor < queue.len() {
        let (parent, parent_idx, depth) = queue[cursor];
        cursor += 1;
        if depth >= MAX_SUB_DEPTH {
            continue;
        }
        for child in parent.subagents.iter().filter(|sub| {
            thread_filter.is_none_or(|id| sub.thread_id.as_deref().is_none_or(|tid| tid == id))
        }) {
            let child_idx = forest.nodes.len();
            let own_width = if child.role == AgentRole::Subsession {
                SUBSESSION_WIDTH
            } else {
                MINI_WIDTH
            };
            forest.nodes.push(MeasuredMini {
                parent_id: parent.id.as_str(),
                session: child.as_ref(),
                child_indices: Vec::new(),
                own_width,
                subtree_width: own_width,
                subtree_height: MINI_HEIGHT,
            });
            if let Some(idx) = parent_idx {
                forest.nodes[idx].child_indices.push(child_idx);
            } else {
                forest.root_indices.push(child_idx);
            }
            queue.push((child, Some(child_idx), depth + 1));
        }
    }
    forest
}

fn finalize_mini_forest(mut forest: MiniForest<'_>) -> MiniForest<'_> {
    for idx in (0..forest.nodes.len()).rev() {
        let child_count = forest.nodes[idx].child_indices.len();
        if child_count == 0 {
            continue;
        }
        let mut max_w = 0.0f32;
        let mut sum_h = 0.0f32;
        for &ci in &forest.nodes[idx].child_indices {
            max_w = max_w.max(forest.nodes[ci].subtree_width);
            sum_h += forest.nodes[ci].subtree_height;
        }
        sum_h += ((child_count - 1) as f32) * MINI_GAP_Y;
        forest.nodes[idx].subtree_width = forest.nodes[idx].own_width + MINI_GAP_X + max_w;
        forest.nodes[idx].subtree_height = MINI_HEIGHT.max(sum_h);
    }
    if !forest.root_indices.is_empty() {
        let mut max_w = 0.0f32;
        for &ri in &forest.root_indices {
            max_w = max_w.max(forest.nodes[ri].subtree_width);
            forest.total_height += forest.nodes[ri].subtree_height;
        }
        forest.total_height += ((forest.root_indices.len() - 1) as f32) * MINI_GAP_Y;
        forest.extra_width = MINI_GAP_X + max_w;
    }
    forest
}

fn finalize_geometry(state: PlacementState<'_>) -> TierGeometry<'_> {
    let group_gap = HORIZONTAL_GAP * GROUP_GAP_FACTOR;
    TierGeometry {
        captains: state.captains,
        crew: state.crew,
        total_width: (state.cursor_x - group_gap).max(NODE_WIDTH),
        captain_extra_height: state.captain_extra_height,
    }
}

fn collect_sub_map<'a>(
    captains: &[&'a SessionRecord],
    crew: &[&'a SessionRecord],
    ctx: TierContext<'_>,
) -> HashMap<&'a str, MiniForest<'a>> {
    captains
        .iter()
        .chain(crew.iter())
        .map(|session| (session.id.as_str(), measure_mini_forest(session, ctx)))
        .collect()
}

fn place_captain_groups<'a>(
    captains: &[&'a SessionRecord],
    crew_by_captain: &HashMap<&'a str, Vec<&'a SessionRecord>>,
    sub_map: &mut HashMap<&'a str, MiniForest<'a>>,
    state: &mut PlacementState<'a>,
) {
    let group_gap = HORIZONTAL_GAP * GROUP_GAP_FACTOR;
    let make_unit = |session, x, has_children, sub_forest| PlacedUnit {
        session,
        x,
        has_children,
        sub_forest,
    };

    for captain in captains {
        let members = crew_by_captain
            .get(captain.id.as_str())
            .map_or(&[][..], Vec::as_slice);
        let cap_forest = sub_map.remove(captain.id.as_str()).unwrap_or_default();
        let cap_w = NODE_WIDTH + cap_forest.extra_width;
        let cap_h = cap_forest.total_height;
        state.captain_extra_height = state
            .captain_extra_height
            .max(((cap_h - NODE_HEIGHT) * HALF).max(0.0));

        let rows: Vec<(MiniForest<'a>, f32)> = members
            .iter()
            .map(|m| {
                let forest = sub_map.remove(m.id.as_str()).unwrap_or_default();
                let width = NODE_WIDTH + forest.extra_width;
                (forest, width)
            })
            .collect();
        let crew_w = if rows.is_empty() {
            NODE_WIDTH
        } else {
            rows.iter().map(|(_, w)| *w).sum::<f32>() + ((rows.len() - 1) as f32) * HORIZONTAL_GAP
        };
        let group_w = cap_w.max(crew_w);
        let cap_x = state.cursor_x + (group_w - cap_w) * HALF;
        state
            .captains
            .push(make_unit(captain, cap_x, !members.is_empty(), cap_forest));
        let mut mx = state.cursor_x + (group_w - crew_w) * HALF;
        for (member, (forest, width)) in members.iter().zip(rows) {
            state.crew.push(make_unit(member, mx, false, forest));
            mx += width + HORIZONTAL_GAP;
        }
        state.cursor_x += group_w + group_gap;
    }
}

fn place_orphan_crew<'a>(
    orphan_crew: &[&'a SessionRecord],
    sub_map: &mut HashMap<&'a str, MiniForest<'a>>,
    state: &mut PlacementState<'a>,
) {
    for member in orphan_crew {
        let forest = sub_map.remove(member.id.as_str()).unwrap_or_default();
        let width = NODE_WIDTH + forest.extra_width;
        state.crew.push(PlacedUnit {
            session: member,
            x: state.cursor_x,
            has_children: false,
            sub_forest: forest,
        });
        state.cursor_x += width + HORIZONTAL_GAP;
    }
}

fn partition_crew<'a>(
    captains: &[&'a SessionRecord],
    crew: &[&'a SessionRecord],
) -> (
    HashMap<&'a str, Vec<&'a SessionRecord>>,
    Vec<&'a SessionRecord>,
) {
    let mut by_captain: HashMap<&'a str, Vec<&'a SessionRecord>> = HashMap::new();
    let mut orphans = Vec::new();
    for member in crew {
        match member.parent_id.as_deref() {
            Some(parent) if captains.iter().any(|c| c.id == parent) => {
                by_captain.entry(parent).or_default().push(member);
            }
            _ => orphans.push(*member),
        }
    }
    (by_captain, orphans)
}
