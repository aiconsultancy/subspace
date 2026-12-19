//! Regression tests for Session Flow performance optimisations:
//! - O(1) `Arc<SessionRecord>` indexed lookup parity & mutation invalidation
//! - Bounded, coalesced diff run partitioning
//! - Snapshot revision guard & idempotent live activity merging

use std::sync::Arc;

use super::live_harness::{live_mock_server, load_fleet_with_details};
use crate::demo::aurora_demo_fleet;
use crate::diff_runs::{DiffLineKind, MAX_DIFF_LINES, partition_diff_runs};
use crate::live_activity::merge_live_activity;
use crate::live_state::LiveFleetState;
use crate::records::SessionRecord;

const TEST_NOW_MS: i64 = 1_750_000_000_000;

fn collect_all_ids(sessions: &[Arc<SessionRecord>], out: &mut Vec<String>) {
    for session in sessions {
        out.push(session.id.clone());
        collect_all_ids(&session.subagents, out);
    }
}

#[test]
fn session_index_matches_recursive_lookup_and_invalidates_on_mutation() {
    let mut fleet = aurora_demo_fleet();
    let mut ids = Vec::new();
    collect_all_ids(&fleet.sessions, &mut ids);
    assert!(!ids.is_empty());

    for id in &ids {
        let first = fleet.find_session_arc(id).expect("indexed lookup");
        let second = fleet.find_session_arc(id).expect("repeated lookup");
        assert!(
            Arc::ptr_eq(&first, &second),
            "repeated lookups for {id} must share the same Arc without cloning"
        );
        let recursive = fleet
            .sessions
            .iter()
            .find_map(|session| session.find_recursive(id))
            .expect("recursive lookup");
        assert!(first.as_ref() == recursive);
    }
    assert!(fleet.find_session_arc("nonexistent-node").is_none());

    let sub_id = "sub-wren-bench";
    let updated_summary = "Updated benchmark summary";
    let target = fleet.find_session_mut(sub_id).expect("mutable subagent");
    target.summary = updated_summary.to_owned();
    let session_id = target.session_id.clone();

    let after = fleet.find_session(sub_id).expect("reindexed subagent");
    assert_eq!(after.summary, updated_summary);

    let by_sid = fleet
        .find_by_session_id_mut(&session_id)
        .expect("mutable by session_id");
    by_sid.summary = "Updated by session_id".to_owned();
    assert_eq!(
        fleet.find_session(sub_id).expect("after sid edit").summary,
        "Updated by session_id"
    );
}

#[test]
fn partition_diff_runs_coalesces_contiguous_lines_and_bounds_large_diffs() {
    let empty = partition_diff_runs("", MAX_DIFF_LINES);
    assert!(empty.runs.is_empty());
    assert_eq!(empty.omitted_lines, 0);

    let sample = "\
--- a/file.rs
+++ b/file.rs
@@ -1,2 +1,3 @@
 context
-old one
-old two
+new one
+new two";
    let preview = partition_diff_runs(sample, MAX_DIFF_LINES);
    assert_eq!(preview.omitted_lines, 0);
    assert_eq!(preview.runs.len(), 5);
    assert_eq!(preview.runs[0].kind, DiffLineKind::Context);
    assert_eq!(preview.runs[0].text, "--- a/file.rs\n+++ b/file.rs");
    assert_eq!(preview.runs[1].kind, DiffLineKind::Hunk);
    assert_eq!(preview.runs[2].kind, DiffLineKind::Context);
    assert_eq!(preview.runs[3].kind, DiffLineKind::Deletion);
    assert_eq!(preview.runs[3].text, "-old one\n-old two");
    assert_eq!(preview.runs[4].kind, DiffLineKind::Addition);
    assert_eq!(preview.runs[4].text, "+new one\n+new two");

    let huge_lines = 10_000usize;
    let huge: String = (0..huge_lines)
        .map(|i| format!("+added line {i}\n"))
        .collect();
    let bounded = partition_diff_runs(&huge, MAX_DIFF_LINES);
    assert_eq!(bounded.omitted_lines, huge_lines - MAX_DIFF_LINES);
    assert_eq!(bounded.runs.len(), 1);
    assert_eq!(bounded.runs[0].kind, DiffLineKind::Addition);
    assert_eq!(bounded.runs[0].text.lines().count(), MAX_DIFF_LINES);
}

#[test]
fn snapshot_revision_guard_and_noop_activity_skip_redundant_work() {
    let mut live = LiveFleetState::new(None, None);
    assert!(!live.matches_snapshot_revision("aurora", 1));

    live.last_snapshot_revision = Some(("aurora".to_owned(), 7));
    assert!(live.matches_snapshot_revision("aurora", 7));
    assert!(!live.matches_snapshot_revision("aurora", 8));
    assert!(!live.matches_snapshot_revision("cygnus", 7));

    live.clear_live_session_state();
    assert!(!live.matches_snapshot_revision("aurora", 7));

    let mock = live_mock_server();
    let (client, mut fleet) = load_fleet_with_details(mock.base_url(), "ses_crew_1", TEST_NOW_MS);
    let activity = client.activity("lark", None).expect("activity");

    assert!(merge_live_activity(&mut fleet, &activity, TEST_NOW_MS));
    assert!(
        !merge_live_activity(&mut fleet, &activity, TEST_NOW_MS),
        "re-applying an identical activity snapshot must report no change"
    );
}
