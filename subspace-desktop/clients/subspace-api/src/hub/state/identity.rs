//! A verified account transition retires jobs and cached account data. A
//! scope that may have changed without one only tells the Spaces.

use super::State;
use crate::Error;

#[cfg(feature = "test-support")]
impl super::ScopeGeneration {
    /// The generation `n`, for a test that compares two.
    // qual:test_helper
    pub fn for_test(n: u64) -> Self {
        Self(n)
    }
}

impl State {
    pub(in crate::hub) fn retire_if_account_changed(
        &mut self,
        identity: &Result<String, Error>,
        boot_error: Option<Error>,
    ) -> bool {
        let refused = matches!(boot_error, Some(Error::SignInNeeded | Error::Forbidden));
        let changed = self.snapshot.me.as_ref().is_some_and(|previous| {
            identity
                .as_ref()
                .is_ok_and(|actor| actor != &previous.user_id)
        });
        if refused || changed {
            self.retire_account();
        }
        refused || changed
    }

    pub(in crate::hub) fn retire_project_access(&mut self) {
        use crate::hub::{HubStatus, IssueSnapshot, IssueStatus};

        let reopen = self.snapshot.issue.as_ref().map(|issue| {
            let status = if issue.profile_id == crate::PROFILE_ID {
                IssueStatus::Loading
            } else {
                IssueStatus::Unavailable
            };
            IssueSnapshot::new(&issue.identifier, &issue.profile_id, status)
        });
        self.retire_account();
        self.snapshot.issue = reopen;
        self.snapshot.scope_epoch = self.snapshot.scope_epoch.wrapping_add(1);
        self.snapshot.status = HubStatus::Loading;
        self.changed();
    }

    /// Tells the Spaces, while the hub runs, to read their initiatives
    /// again: the scope epoch moves and the generation stays.
    pub(in crate::hub) fn announce_scope(&mut self) {
        if self.is_running() {
            self.snapshot.scope_epoch = self.snapshot.scope_epoch.wrapping_add(1);
            self.changed();
        }
    }

    fn retire_account(&mut self) {
        self.snapshot.generation.0 = self.snapshot.generation.0.wrapping_add(1);
        self.snapshot.me = None;
        self.member_initiatives.clear();
        self.snapshot.projects.clear();
        self.snapshot.issue = None;
        self.snapshot.live = crate::hub::LiveStatus::Connecting;
        self.clear_list();
        let activity = self.pending_activity.take().or_else(|| {
            self.snapshot
                .activity
                .as_ref()
                .map(|view| view.query().clone())
        });
        self.clear_activity();
        self.pending_activity = activity;
        self.project_refresh = Default::default();
        self.live_reads = Default::default();
        self.reset_references();
        self.drafts.clear();
        self.uploads.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::State;
    use crate::{
        Error, ListQuery, ListTab,
        hub::worker::{Job, Task},
    };

    fn fixture_member() -> crate::model::Me {
        serde_json::from_value(serde_json::json!({
            "userId": "first",
            "kind": "human",
            "displayName": "Fixture",
        }))
        .unwrap()
    }

    #[test]
    fn account_refusal_retires_an_in_flight_list_after_a_project_refresh() {
        let mut state = State::new("https://fixture.example", "Fixture");
        let list = Job::new(&state, Task::List(ListQuery::new(ListTab::All)));
        assert!(list.current(&state));
        assert!(!state.retire_if_account_changed(&Ok("fixture".into()), None));
        assert!(list.current(&state));

        assert!(state.retire_if_account_changed(&Err(Error::Forbidden), Some(Error::Forbidden)));
        assert!(!list.current(&state));
    }
    #[test]
    fn a_new_account_cannot_reuse_the_previous_accounts_fresh_list() {
        use crate::model::IssueGroups;

        let mut state = State::new("https://fixture.example", "Fixture");
        state.snapshot.me = Some(fixture_member());
        state.install_list(IssueGroups {
            group_by: "stateType".into(),
            groups: Vec::new(),
        });

        assert!(state.retire_if_account_changed(&Ok("second".into()), None));
        assert!(state.snapshot.list().is_none());
        assert!(state.snapshot.updated_at().is_none());
        assert!(state.snapshot.me().is_none());
    }
    #[test]
    fn a_project_access_change_drops_the_old_issue_snapshot_and_fences_pending_reads() {
        use crate::hub::{HubStatus, IssueSnapshot, IssueStatus};

        let mut state = State::new("https://fixture.example", "Fixture");
        state.snapshot.me = Some(fixture_member());
        let mut issue = IssueSnapshot::new("FIX-1", crate::PROFILE_ID, IssueStatus::Loaded);
        issue.milestone_name = Some("Previously visible".into());
        state.snapshot.issue = Some(issue);
        let in_flight = Job::new(&state, Task::Issue("FIX-1".into()));

        state.retire_project_access();

        assert!(!in_flight.current(&state));
        assert_eq!(state.snapshot.status(), &HubStatus::Loading);
        let reopened = state.snapshot.issue().unwrap();
        assert_eq!(reopened.identifier, "FIX-1");
        assert_eq!(reopened.status(), &IssueStatus::Loading);
        assert!(reopened.milestone_name.is_none());
    }

    #[test]
    fn an_account_switch_discards_activity_rows_and_retains_the_read_intent() {
        use crate::{ActivityQuery, hub::ActivitySnapshot};

        let mut state = State::new("https://fixture.example", "Fixture");
        state.snapshot.me = Some(fixture_member());
        let query = ActivityQuery::default().project(Some("SUB"));
        state.snapshot.activity = Some(ActivitySnapshot::new(query.clone()));

        assert!(state.retire_if_account_changed(&Ok("second".into()), None));
        assert!(state.snapshot.activity().is_none());
        assert_eq!(state.pending_activity, Some(query));
    }
}
