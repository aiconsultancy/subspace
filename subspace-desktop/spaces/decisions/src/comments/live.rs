//! Changes made elsewhere to the open decision: its project's update
//! stream says what changed, and the decision with its comments, or only
//! its comments, are read again while what shows stays in place. A
//! reconnected stream reads the decision again, since hints sent meanwhile
//! were missed. The stream belongs to the account it was opened for and
//! closes with the page.

use gpui_kit::{AppContext as _, Context, Task};
use subspace_api_client::decision_updates::DecisionUpdate;

use crate::Decisions;

/// The stream of one project's hints, while the Space follows it.
pub(crate) struct Follow {
    project: String,
    _task: Task<()>,
}

// qual:allow(coupling, oi) reason: "Live hints come from the account's stream and re-read the Space's page and comments."
impl Decisions {
    /// Follows `project`, the open decision's, unless already following it.
    pub(super) fn follow_updates(&mut self, project: &str, cx: &mut Context<Self>) {
        if self
            .decision_updates
            .as_ref()
            .is_some_and(|follow| follow.project == project)
        {
            return;
        }
        let follow = self.comment_service.follow.clone();
        let lease = self.lease.clone();
        let epoch = self.account_epoch;
        let scope = project.to_owned();
        let open = cx.background_spawn(async move { follow(&scope, lease.as_ref()) });
        let task = cx.spawn(async move |this, cx| {
            let Some(mut updates) = open.await else {
                return;
            };
            while let Some(update) = updates.next().await {
                let applied = this.update(cx, |this, cx| this.apply_update(epoch, &update, cx));
                if applied.is_err() {
                    return;
                }
            }
        });
        self.decision_updates = Some(Follow {
            project: project.to_owned(),
            _task: task,
        });
    }

    /// Reads again what `update` changed, if it is the open decision and
    /// the account the stream was opened for is still signed in.
    fn apply_update(&mut self, epoch: u64, update: &DecisionUpdate, cx: &mut Context<Self>) {
        if epoch != self.account_epoch || self.follow_account(cx) {
            return;
        }
        let Some(open) = self
            .comments
            .as_ref()
            .map(|comments| comments.decision.clone())
        else {
            return;
        };
        match update {
            DecisionUpdate::Changed(hint) if hint.decision_id != open => {}
            DecisionUpdate::Changed(hint) if hint.touches_comments() => self.read_comments(cx),
            // A page read reads the comments again too.
            DecisionUpdate::Changed(_) | DecisionUpdate::Resumed => self.read_page(cx),
            DecisionUpdate::Opened | DecisionUpdate::AccessChanged | DecisionUpdate::Lost => {}
        }
    }
}
