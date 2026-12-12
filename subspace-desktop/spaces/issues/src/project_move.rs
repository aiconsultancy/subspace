//! Retained project move preview. Numbers are committed only after the exact list is confirmed.
#[cfg(debug_assertions)]
mod capture;
mod picker;
mod preview;
pub(crate) mod view;
use crate::Issues;
use gpui_kit::{AppContext as _, Context, FocusHandle, Window};
use subspace_api_client::{
    hub::{Hub, IssueWriteScope},
    issue_moves::{MovePreview, MoveResult, Unreconciled},
    issue_writes::IssueSaveError,
    model::IssueDetail,
};

pub(crate) struct ProjectMove {
    pub(crate) id: String,
    focus: FocusHandle,
    pub(crate) scope: IssueWriteScope,
    pub(crate) confirming: bool,
    destination: Option<String>,
    phase: Phase,
    serial: u64,
    previous_focus: Option<FocusHandle>,
}
enum Phase {
    Choosing,
    Loading,
    Preview(MovePreview),
    Sending,
    Unconfirmed(MovePreview),
    /// The move committed, but some sub-issues could not be confirmed in
    /// the destination: they are listed for the person to check.
    Moved(Committed),
    Failed(IssueSaveError),
}

/// A move that committed: the root's stable ID, which opens it wherever it
/// is now, its number after the move, and the sub-issues not confirmed in
/// the destination.
pub(crate) struct Committed {
    pub(crate) id: String,
    pub(crate) identifier: String,
    pub(crate) unreconciled: Vec<Unreconciled>,
}

/// What confirming or checking a move found.
type MoveOutcome = Result<Committed, IssueSaveError>;

/// Whether `issue` is the previewed root moved into the destination.
fn moved_root(preview: &MovePreview, issue: &IssueDetail) -> Result<String, IssueSaveError> {
    if preview.root_moved_to(&issue.fields.identifier)
        && issue.fields.project_id == preview.destination.id
    {
        Ok(issue.fields.identifier.clone())
    } else {
        Err(IssueSaveError::Conflict)
    }
}

/// The committed move a result shows: the root's number as NETT recorded
/// it for this plan, which stays right even if the root moved again since,
/// or else the root read in the destination.
fn committed(preview: &MovePreview, result: MoveResult) -> MoveOutcome {
    let identifier = match result.recorded_root() {
        Some(recorded) => recorded.to_owned(),
        None => moved_root(preview, &result.issue)?,
    };
    Ok(Committed {
        id: result.issue.fields.id,
        identifier,
        unreconciled: result.unreconciled,
    })
}

/// A confirmed move's result, with the debug capture's invented
/// sub-issues when it asks for them.
#[cfg(debug_assertions)]
fn captured(preview: &MovePreview, mut result: MoveResult) -> MoveResult {
    result.unreconciled = capture::unreconciled(preview, std::mem::take(&mut result.unreconciled));
    result
}

#[cfg(not(debug_assertions))]
fn captured(_: &MovePreview, result: MoveResult) -> MoveResult {
    result
}

/// Confirms `preview`, or checks a move that went unanswered. A check that
/// fails for any reason but a conflict leaves the move to be checked again.
fn confirm(
    hub: &Hub,
    scope: &IssueWriteScope,
    preview: &MovePreview,
    id: &str,
    checking: bool,
) -> MoveOutcome {
    let result = if checking && subspace_api_client::backend() == subspace_api_client::Backend::Nett
    {
        // NETT replays the identical confirmation when it records moves;
        // otherwise every previewed issue is read again and nothing is
        // resent.
        hub.verify_issue_move(scope, preview)
            .and_then(|result| committed(preview, result))
    } else if checking {
        hub.latest_issue(scope, id).and_then(|issue| {
            Ok(Committed {
                identifier: moved_root(preview, &issue)?,
                id: issue.fields.id,
                unreconciled: Vec::new(),
            })
        })
    } else {
        hub.move_issue(scope, preview)
            .and_then(|result| committed(preview, captured(preview, result)))
    };
    result.map_err(|error| match error {
        IssueSaveError::Conflict => error,
        _ if checking => IssueSaveError::Unconfirmed,
        _ => error,
    })
}
impl ProjectMove {
    fn busy(&self) -> bool {
        matches!(self.phase, Phase::Loading | Phase::Sending)
    }
    /// Whether the move was sent and may have happened, so no fresh
    /// preview may follow.
    fn sent(&self) -> bool {
        matches!(self.phase, Phase::Unconfirmed(_) | Phase::Moved(..))
    }
}

// qual:allow(coupling, oi) reason: "The move workflow owns async result fences and coordinates the board, scope and focus."
impl Issues {
    pub(crate) fn open_project_move(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_edit_issue() {
            return;
        }
        let Some(issue) = self.issue_view.snapshot.as_ref().and_then(|s| s.detail()) else {
            return;
        };
        self.start_project_move(issue.fields.id.clone(), window, cx);
    }

    pub(crate) fn resume_project_move(
        &mut self,
        id: &str,
        scope: &IssueWriteScope,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let open = self.issue_view.snapshot.as_ref().and_then(|s| s.detail());
        let current_scope = self.hub.as_ref().and_then(|hub| hub.issue_write_scope());
        // Saving refreshes the issue while keeping its detail. The preview
        // reads the issue again before offering any move.
        if self.is_ready()
            && current_scope.as_ref() == Some(scope)
            && open.is_some_and(|open| open.fields.id == id && open.fields.archived_at.is_none())
        {
            self.start_project_move(id.to_owned(), window, cx);
        }
    }

    fn start_project_move(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        if self.editor.is_some() || self.project_move.is_some() {
            return;
        }
        let Some(scope) = self.hub.as_ref().and_then(|hub| hub.issue_write_scope()) else {
            return;
        };
        let previous_focus = window.focused(cx);
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        self.project_move = Some(ProjectMove {
            focus,
            confirming: false,
            id,
            scope,
            destination: None,
            phase: Phase::Choosing,
            serial: 0,
            previous_focus,
        });
        cx.notify();
    }
    pub(crate) fn close_project_move(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self
            .project_move
            .as_ref()
            .is_some_and(|m| matches!(m.phase, Phase::Sending))
        {
            return;
        }
        if let Some(state) = self.project_move.take() {
            state
                .previous_focus
                .unwrap_or_else(|| self.focus.clone())
                .focus(window, cx);
        }
        self.menu = None;
        cx.notify();
    }
    fn load_move_preview(&mut self, cx: &mut Context<Self>) {
        let (Some(state), Some(hub)) = (self.project_move.as_mut(), self.hub.clone()) else {
            return;
        };
        let Some(destination) = state.destination.clone() else {
            return;
        };
        if state.busy() || state.sent() {
            return;
        }
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        state.serial = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (serial, id, scope) = (state.serial, state.id.clone(), state.scope.clone());
        state.phase = Phase::Loading;
        cx.spawn(async move |this, cx| {
            let check_scope = scope.clone();
            let result = cx
                .background_spawn(async move { hub.preview_issue_move(&scope, &id, &destination) })
                .await;
            let _ = this.update(cx, |this, cx| {
                if let Some(state) = this.current_move(serial, &check_scope) {
                    state.phase = match result {
                        Ok(preview) => Phase::Preview(preview),
                        Err(error) => Phase::Failed(error),
                    };
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }
    fn current_move(&mut self, serial: u64, scope: &IssueWriteScope) -> Option<&mut ProjectMove> {
        if self.hub.as_ref()?.issue_write_scope().as_ref() != Some(scope) {
            return None;
        }
        self.project_move
            .as_mut()
            .filter(|s| s.serial == serial && &s.scope == scope)
    }
    fn confirm_project_move(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.send_project_move(false, window, cx);
    }
    fn check_project_move(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.send_project_move(true, window, cx);
    }
    fn send_project_move(&mut self, checking: bool, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(state), Some(hub)) = (self.project_move.as_mut(), self.hub.clone()) else {
            return;
        };
        let preview = match (&state.phase, checking) {
            (Phase::Preview(preview), false) | (Phase::Unconfirmed(preview), true) => {
                preview.clone()
            }
            _ => return,
        };
        let (scope, serial, id) = (state.scope.clone(), state.serial, state.id.clone());
        state.phase = Phase::Sending;
        cx.spawn_in(window, async move |this, cx| {
            let sent = preview.clone();
            let check_scope = scope.clone();
            let result = cx
                .background_spawn(async move { confirm(&hub, &scope, &sent, &id, checking) })
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.current_move(serial, &check_scope).is_some() {
                    this.settle_project_move(&preview, result, window, cx);
                }
            });
        })
        .detach();
        cx.notify();
    }
    /// Shows what confirming or checking the move found. A move that
    /// committed opens the moved issue, unless some of its sub-issues could
    /// not be confirmed in the destination: those are listed first.
    fn settle_project_move(
        &mut self,
        preview: &MovePreview,
        result: MoveOutcome,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let phase = match result {
            Ok(committed) => {
                if committed.unreconciled.is_empty() {
                    return self.finish_project_move(committed.id, window, cx);
                }
                self.reload_list(cx);
                Phase::Moved(committed)
            }
            Err(IssueSaveError::Conflict) => Phase::Failed(IssueSaveError::Conflict),
            Err(IssueSaveError::Unconfirmed) => Phase::Unconfirmed(preview.clone()),
            Err(error) => Phase::Failed(error),
        };
        if let Some(state) = &mut self.project_move {
            state.phase = phase;
        }
        cx.notify();
    }
    /// Closes the move and opens the moved root by its stable ID: the number
    /// it was given may be gone if it has moved again since.
    fn finish_project_move(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(state) = &mut self.project_move {
            state.phase = Phase::Choosing;
        }
        self.close_project_move(window, cx);
        self.reload_list(cx);
        self.open_detail(id, cx);
    }
}

// qual:allow(coupling, oi) reason: "The explicit review action coordinates retained state and keyboard focus."
impl Issues {
    pub(crate) fn review_project_move(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.menu.is_some() {
            return;
        }
        if let Some(state) = &mut self.project_move
            && matches!(state.phase, Phase::Preview(_))
        {
            state.confirming = true;
            self.focus.focus(window, cx);
            cx.notify();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Issues, Phase};
    use crate::tests::{
        offline::{Offline, board_with_hub, offline_with, settle_board},
        render,
    };
    use gpui_kit::{Context, Entity, TestAppContext, VisualTestContext, Window};
    use serde_json::json;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };
    #[gpui_kit::test]
    fn a_cancelled_preview_cannot_replace_a_new_move_session(cx: &mut TestAppContext) {
        let count = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(AtomicBool::new(false));
        let returned = Arc::new(AtomicBool::new(false));
        let (calls, held, done) = (count.clone(), release.clone(), returned.clone());
        let fixture = offline_with(move |r| move_route(r, &calls, &held, &done));
        let (board, cx) = previewing_a_move_to_ops(&fixture, cx);
        settle_board(&board, cx, |_| count.load(Ordering::SeqCst) == 1);
        cx.update(|window, cx| {
            board.update(cx, |b, cx| {
                b.close_project_move(window, cx);
                ask_for_a_move_to_ops(b, window, cx);
            })
        });
        settle_board(
            &board,
            cx,
            |b| matches!(&b.project_move.as_ref().unwrap().phase,Phase::Preview(p) if p.issues[0].new_identifier.as_deref()==Some("OPS-8")),
        );
        release.store(true, Ordering::SeqCst);
        settle_board(&board, cx, |_| returned.load(Ordering::SeqCst));
        for _ in 0..20 {
            cx.run_until_parked();
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        render(cx);
        assert!(board.read_with(cx,|b,_|matches!(&b.project_move.as_ref().unwrap().phase,Phase::Preview(p) if p.issues[0].new_identifier.as_deref()==Some("OPS-8"))));
        assert_eq!(
            fixture
                .mock
                .requests()
                .iter()
                .filter(|r| r.path.ends_with("/move"))
                .count(),
            0
        );
    }
    /// Subspace API moves an archived sub-issue with its parent and keeps
    /// it archived, so the default build neither warns nor disables Move.
    #[gpui_kit::test]
    fn an_archived_sub_issue_does_not_block_a_subspace_move(cx: &mut TestAppContext) {
        let fixture = offline_with(|r| {
            let path = r.path.split('?').next().unwrap();
            if !path.ends_with("move-preview") {
                return move_route(
                    r,
                    &AtomicUsize::new(1),
                    &AtomicBool::new(true),
                    &AtomicBool::new(false),
                );
            }
            Some((200, json!({"token":"b".repeat(64),
                "source":{"id":"project-SUB","key":"SUB","name":"Fixture"},
                "destination":{"id":"project-OPS","key":"OPS","name":"Operations"},
                "issues":[
                    {"id":"2","version":1,"oldIdentifier":"SUB-2","newIdentifier":"OPS-9","stateId":"state",
                     "stateName":"Started","cycleCleared":false,"milestoneCleared":false,"estimateCleared":false,
                     "parentDetached":false,"archived":false},
                    {"id":"3","version":1,"oldIdentifier":"SUB-3","newIdentifier":"OPS-10","stateId":"state",
                     "stateName":"Done","cycleCleared":false,"milestoneCleared":false,"estimateCleared":false,
                     "parentDetached":false,"archived":true}]}).to_string()))
        });
        let (board, cx) = previewing_a_move_to_ops(&fixture, cx);
        settle_board(
            &board,
            cx,
            |b| matches!(&b.project_move.as_ref().unwrap().phase, Phase::Preview(p) if p.issues.len() == 2),
        );
        cx.update(|window, cx| {
            board.update(cx, |b, cx| {
                b.menu = None;
                b.review_project_move(window, cx);
            })
        });
        assert!(board.read_with(cx, |b, _| b.project_move.as_ref().unwrap().confirming));
        assert!(board.read_with(cx, |b, _| !b.palette_commands().is_empty()));
        render(cx);
        assert!(crate::tests::has(cx, "issue-move-identifiers"));
        assert!(!crate::tests::has(cx, "issue-move-archived"));
        assert!(crate::tests::has(cx, "issue-move-confirm"));
        let disabled = cx.update(|window, _| {
            use gpui_kit::test::TestWindowExt as _;
            window.find("issue-move-confirm").disabled()
        });
        assert_ne!(
            disabled,
            Some(true),
            "Move stays available in the default build"
        );
    }
    /// The board, after a move to OPS committed with `unreconciled`
    /// sub-issues it could not confirm, as a NETT move may.
    fn moved_with<'a>(
        fixture: &Offline,
        cx: &'a mut TestAppContext,
        unreconciled: Vec<subspace_api_client::issue_moves::Unreconciled>,
    ) -> (Entity<Issues>, &'a mut VisualTestContext) {
        let (board, cx) = previewing_a_move_to_ops(fixture, cx);
        let preview = |b: &Issues| match &b.project_move.as_ref().unwrap().phase {
            Phase::Preview(preview) => Some(preview.clone()),
            _ => None,
        };
        settle_board(&board, cx, |b| preview(b).is_some());
        let preview = board.read_with(cx, |b, _| preview(b)).unwrap();
        let moved = super::Committed {
            id: "2".into(),
            identifier: "OPS-8".into(),
            unreconciled,
        };
        cx.update(|window, cx| {
            board.update(cx, |b, cx| {
                b.menu = None;
                b.review_project_move(window, cx);
                b.settle_project_move(&preview, Ok(moved), window, cx);
            })
        });
        render(cx);
        (board, cx)
    }

    fn fixture() -> Offline {
        offline_with(|r| {
            move_route(
                r,
                &AtomicUsize::new(1),
                &AtomicBool::new(true),
                &AtomicBool::new(false),
            )
        })
    }

    /// A NETT move can commit while some of its sub-issues cannot be read
    /// back in the destination: they are listed, with what was found, and
    /// the moved issue opens only when the person asks.
    #[gpui_kit::test]
    fn a_move_with_sub_issues_it_could_not_confirm_lists_them_first(cx: &mut TestAppContext) {
        use subspace_api_client::issue_moves::{Unreconciled, UnreconciledReason};
        let unreconciled = vec![
            Unreconciled::new("3", "SUB-3", UnreconciledReason::Elsewhere),
            Unreconciled::new(
                "4",
                "SUB-4",
                UnreconciledReason::Unread(subspace_api_client::Error::NotFound),
            ),
        ];
        let fixture = fixture();
        let (board, cx) = moved_with(&fixture, cx, unreconciled);
        assert!(crate::tests::has(cx, "issue-move-unreconciled"));
        assert!(crate::tests::has(cx, "issue-move-open"));
        // A short list keeps Open right below it.
        cx.update(|window, _| {
            use gpui_kit::test::TestWindowExt as _;
            let list = window.find("issue-move-unreconciled").bounds();
            let open = window.find("issue-move-open").bounds();
            assert!(
                open.top() - list.bottom() < gpui_kit::px(40.),
                "{list:?} {open:?}"
            );
        });
        // The move happened: no fresh preview replaces the list.
        board.update(cx, |b, cx| b.load_move_preview(cx));
        assert!(board.read_with(cx, |b, _| matches!(
            &b.project_move.as_ref().unwrap().phase,
            Phase::Moved(moved) if moved.identifier == "OPS-8" && moved.unreconciled.len() == 2
        )));
        cx.update(|window, cx| {
            board.update(cx, |b, cx| b.finish_project_move("2".into(), window, cx))
        });
        assert!(board.read_with(cx, |b, _| b.project_move.is_none()));
    }

    /// A move that committed opens its root by the root's stable ID, not by
    /// the number it was given, which is gone once the root moves again.
    #[gpui_kit::test]
    fn a_committed_move_opens_the_root_by_its_id(cx: &mut TestAppContext) {
        // NETT recorded OPS-8, but the root may have moved on since.
        let fixture = fixture();
        let (board, cx) = moved_with(&fixture, cx, Vec::new());
        let opened = board.read_with(cx, |b, _| {
            assert!(b.project_move.is_none(), "the move panel closed");
            b.hub.as_ref().and_then(|hub| {
                hub.snapshot()
                    .issue()
                    .map(|issue| issue.identifier().to_owned())
            })
        });
        assert_eq!(opened.as_deref(), Some("2"));
    }

    /// However many sub-issues a large move could not confirm, the list
    /// scrolls and Open stays in view.
    #[gpui_kit::test]
    fn a_long_list_of_unconfirmed_sub_issues_keeps_open_in_view(cx: &mut TestAppContext) {
        use subspace_api_client::issue_moves::{Unreconciled, UnreconciledReason};
        let unreconciled = (0..300)
            .map(|n| {
                Unreconciled::new(
                    n.to_string(),
                    format!("SUB-{n}"),
                    UnreconciledReason::NotChecked,
                )
            })
            .collect();
        let fixture = fixture();
        let (_board, cx) = moved_with(&fixture, cx, unreconciled);
        cx.update(|window, _| {
            use gpui_kit::test::TestWindowExt as _;
            let open = window.find("issue-move-open");
            assert!(open.visible(), "Open is in view: {:?}", open.bounds());
            let list = window.find("issue-move-unreconciled").bounds();
            assert!(list.bottom() <= open.bounds().top(), "{list:?} above Open");
            assert!(
                list.size.height < gpui_kit::px(300. * 20.),
                "the list scrolls"
            );
        });
    }
    /// Mounts the board on `fixture`, opens SUB-2 and asks for a preview of
    /// its move to OPS.
    fn previewing_a_move_to_ops<'a>(
        fixture: &Offline,
        cx: &'a mut TestAppContext,
    ) -> (Entity<Issues>, &'a mut VisualTestContext) {
        let (board, cx) = board_with_hub(fixture, cx);
        settle_board(&board, cx, |b| b.can_create_issue());
        board.update(cx, |b, cx| b.open_detail("SUB-2".into(), cx));
        settle_board(&board, cx, Issues::can_edit_issue);
        cx.update(|window, cx| board.update(cx, |b, cx| ask_for_a_move_to_ops(b, window, cx)));
        (board, cx)
    }
    /// Starts a move of the open issue to OPS and asks for its preview.
    fn ask_for_a_move_to_ops(board: &mut Issues, window: &mut Window, cx: &mut Context<Issues>) {
        board.open_project_move(window, cx);
        board.project_move.as_mut().unwrap().destination = Some("project-OPS".into());
        board.load_move_preview(cx);
    }
    fn move_route(
        r: &subspace_framework::client_test_support::Request,
        calls: &AtomicUsize,
        held: &AtomicBool,
        done: &AtomicBool,
    ) -> Option<(u16, String)> {
        let path = r.path.split('?').next().unwrap();
        if path == "/api/v1/projects" {
            return Some((200,json!({"items":[
            {"id":"project-SUB","key":"SUB","name":"Fixture","defaultStateId":"state-started"},
            {"id":"project-OPS","key":"OPS","name":"Operations","defaultStateId":"ops-started"}],"nextCursor":null}).to_string()));
        }
        if path == "/api/v1/issues/2" {
            let mut issue = subspace_issues_core::test_support::row("2", "Fixture");
            issue["description"] = json!("");
            issue["todos"] = json!([]);
            return Some((200, issue.to_string()));
        }
        if !r.path.ends_with("move-preview") {
            return None;
        }
        let index = calls.fetch_add(1, Ordering::SeqCst);
        if index == 0 {
            let until = std::time::Instant::now() + std::time::Duration::from_secs(3);
            while !held.load(Ordering::SeqCst) && std::time::Instant::now() < until {
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            done.store(true, Ordering::SeqCst);
        }
        Some((200,json!({"token":"a".repeat(64),"source":{"id":"project-SUB","key":"SUB","name":"Fixture"},
                "destination":{"id":"project-OPS","key":"OPS","name":"Operations"},"issues":[{
                    "id":"2","version":1,"oldIdentifier":"SUB-2","newIdentifier":if index==0 {"OPS-7"}else{"OPS-8"},
                    "stateId":"state","stateName":"Started","cycleCleared":false,"milestoneCleared":false,
                    "estimateCleared":false,"parentDetached":false,"archived":false}]}).to_string()))
    }
}
