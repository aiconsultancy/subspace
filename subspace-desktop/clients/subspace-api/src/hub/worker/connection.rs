use super::{Job, Shared, Task, lock};
use crate::{
    Error, PageRequest,
    hub::{HubStatus, IssueStatus, ReadError, ReadPriority},
    model::{Project, WorkflowState},
};
use std::{
    collections::{BTreeSet, HashSet},
    time::Instant,
};

pub(super) fn bootstrap(shared: &Shared, job: &Job) {
    let started_at = Instant::now();
    let me = shared.client.me_afresh();
    let catalogue = me
        .as_ref()
        .map_err(|error| *error)
        .and_then(|me| access_catalogue(&shared.client, me));
    let mut state = lock(&shared.state);
    if !job.current(&state) {
        return;
    }
    if state
        .snapshot
        .identity
        .as_ref()
        .is_some_and(|(seen, _)| *seen > started_at)
    {
        resume_reads(shared, &mut state, job);
        return;
    }
    let identity = me
        .as_ref()
        .map(|me| me.user_id.clone())
        .map_err(|error| *error);
    let result = me.and_then(|me| catalogue.map(|catalogue| (me, catalogue)));
    let retire = state.retire_if_account_changed(&identity, result.as_ref().err().copied());
    state.snapshot.identity = Some((started_at, identity));
    match result {
        Ok((
            me,
            AccessCatalogue {
                mut projects,
                initiatives,
            },
        )) => {
            if matches!(job.task, Task::ReloadProjects) && !retire {
                retain_workflow_states(&mut projects, &mut state.snapshot.projects);
            }
            state.snapshot.me = Some(me);
            state.member_initiatives = initiatives;
            state.snapshot.projects = projects;
            state.project_refresh.replaced();
            state.snapshot.status = HubStatus::Ready;
            state.initial_access_retry = false;
            state.initial_access_ready = false;
            if retire {
                enqueue_open(shared, &mut state);
            } else {
                resume_reads(shared, &mut state, job);
            }
        }
        Err(error) => {
            if reject_catalogue(&mut state, error) {
                shared.enqueue(&mut state, Task::Bootstrap, ReadPriority::Visible);
            }
        }
    }
    state.changed();
}

/// Record a failed bootstrap. Returns whether a readiness signal that arrived
/// while it ran earns the one automatic retry.
fn reject_catalogue(state: &mut super::State, error: Error) -> bool {
    let reason: crate::hub::ReadError = error.into();
    if let Some(issue) = state
        .snapshot
        .issue
        .as_mut()
        .filter(|issue| issue.detail.is_none())
    {
        issue.status = IssueStatus::Error(reason.clone());
    }
    let sign_in = reason == crate::hub::ReadError::SignInNeeded;
    let retry = state.initial_access_ready && state.initial_access_retry && sign_in;
    state.snapshot.status = HubStatus::Error(reason);
    state.snapshot.list_loading = false;
    // Only a SignInNeeded outcome consumes the latch. A transient failure
    // leaves it for the next bootstrap, which may settle on SignInNeeded.
    if sign_in {
        state.initial_access_ready = false;
    }
    if retry {
        state.initial_access_retry = false;
        state.snapshot.status = HubStatus::Loading;
    }
    retry
}

struct AccessCatalogue {
    projects: Vec<Project>,
    initiatives: BTreeSet<String>,
}

fn access_catalogue(
    client: &crate::Client,
    me: &crate::model::Me,
) -> Result<AccessCatalogue, Error> {
    let projects = projects_for(client, me)?;
    let initiatives = if me.scoped_access().is_some() {
        client
            .member_initiatives()?
            .into_iter()
            .map(|initiative| initiative.id)
            .collect()
    } else {
        BTreeSet::new()
    };
    Ok(AccessCatalogue {
        projects,
        initiatives,
    })
}

fn projects_for(client: &crate::Client, me: &crate::model::Me) -> Result<Vec<Project>, Error> {
    match client.all_projects() {
        Err(Error::Forbidden)
            if me.scoped_access() == Some(crate::model::ScopedAccess::WaitingForInitiative) =>
        {
            Ok(Vec::new())
        }
        result => result,
    }
}

pub(super) fn refresh_projects(shared: &Shared, job: &Job, revision: u64) {
    let recheck = lock(&shared.state)
        .snapshot
        .me
        .as_ref()
        .is_some_and(crate::model::Me::supports_access_recheck);
    if recheck {
        revalidate_access(shared, job, revision);
        return;
    }
    let projects = shared.client.all_projects();
    let mut state = lock(&shared.state);
    if !job.current(&state) {
        return;
    }
    if state.project_refresh.finish(revision, Instant::now())
        && let Ok(mut projects) = projects
    {
        retain_workflow_states(&mut projects, &mut state.snapshot.projects);
        state.snapshot.projects = projects;
        state.project_refresh.replaced();
        state.changed();
    }
}

fn revalidate_access(shared: &Shared, job: &Job, revision: u64) {
    let profile = shared.client.me_afresh();
    let fresh = profile
        .as_ref()
        .map_err(|error| *error)
        .and_then(|me| access_catalogue(&shared.client, me));
    let mut state = lock(&shared.state);
    if !job.current(&state) || !state.project_refresh.finish(revision, Instant::now()) {
        return;
    }
    let previous = state.snapshot.me.as_ref();
    let previous_scope = previous.and_then(crate::model::Me::scoped_access);
    let changed = profile.is_ok_and(|me| {
        previous.is_none_or(|old| old.user_id != me.user_id || previous_scope != me.scoped_access())
    });
    // Keep organisation-wide data offline only while no new access boundary
    // has been learned. A failed catalogue read cannot override a new profile.
    let still_authorised = !changed
        && match fresh {
            Ok(catalogue) => {
                state.member_initiatives == catalogue.initiatives
                    && same_project_access(&state.snapshot.projects, &catalogue.projects)
            }
            Err(error) => previous_scope.is_none() && ReadError::from(error).transient(),
        };
    if !still_authorised {
        shared.reload_project_access(&mut state);
        drop(state);
        crate::search_cache::project_access_changed();
    }
}

fn same_project_access(before: &[Project], after: &[Project]) -> bool {
    use std::collections::BTreeMap;

    let grants: BTreeMap<_, _> = before
        .iter()
        .map(|project| (&project.id, project))
        .collect();
    before.len() == after.len()
        && after.iter().all(|project| {
            grants.get(&project.id).is_some_and(|previous| {
                previous.initiative_id == project.initiative_id
                    && previous.archived_at == project.archived_at
                    && previous.access == project.access
            })
        })
}

fn retain_workflow_states(fresh: &mut [Project], cached: &mut [Project]) {
    for project in fresh {
        if let Some(previous) = cached.iter_mut().find(|previous| {
            previous.id == project.id
                && previous.key == project.key
                && previous.default_state_id == project.default_state_id
                && previous.archived_at == project.archived_at
        }) {
            project.states = std::mem::take(&mut previous.states);
        }
    }
}

fn resume_reads(shared: &Shared, state: &mut super::State, job: &Job) {
    if state.snapshot.status != HubStatus::Ready {
        return;
    }
    if matches!(job.task, Task::Bootstrap) {
        enqueue_open(shared, state);
    } else {
        resume_activity(shared, state);
    }
}

fn enqueue_open(shared: &Shared, state: &mut super::State) {
    if let Some(query) = state.query.clone() {
        state.snapshot.list_loading = true;
        shared.enqueue(state, Task::List(query), ReadPriority::Visible);
    }
    if let Some(issue) = state
        .snapshot
        .issue
        .as_mut()
        .filter(|issue| issue.profile_id == crate::PROFILE_ID)
    {
        issue.status = IssueStatus::Loading;
        issue.decisions.pause();
        let identifier = issue.identifier.clone();
        shared.enqueue(state, Task::Issue(identifier), ReadPriority::Visible);
    }
    resume_activity(shared, state);
}

fn resume_activity(shared: &Shared, state: &mut super::State) {
    if let Some(query) = state.pending_activity.take() {
        shared.begin_activity(state, query);
    }
}

pub(super) fn ensure_states(shared: &Shared, job: &Job, project: &str) -> Result<(), Error> {
    if lock(&shared.state)
        .snapshot
        .projects
        .iter()
        .any(|p| p.key == project && !p.states.is_empty())
    {
        return Ok(());
    }
    let states = state_pages(&shared.client, project)?;
    let mut state = lock(&shared.state);
    if job.current(&state)
        && let Some(project) = state
            .snapshot
            .projects
            .iter_mut()
            .find(|p| p.key == project)
    {
        project.states = states;
        state.changed();
    }
    Ok(())
}

fn state_pages(client: &crate::Client, project: &str) -> Result<Vec<WorkflowState>, Error> {
    let mut request = PageRequest {
        limit: crate::query::MAX_LIST_PAGE_SIZE,
        cursor: None,
    };
    let mut states = vec![];
    let mut cursors = HashSet::new();
    loop {
        let page = client.workflow_states(project, &request)?;
        states.extend(page.items);
        let Some(cursor) = page.next_cursor else {
            return Ok(states);
        };
        if !cursors.insert(cursor.clone()) {
            return Err(Error::InvalidResponse);
        }
        request.cursor = Some(cursor);
    }
}

#[cfg(test)]
mod retry_tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use subspace_framework::client_test_support::Mock;

    use crate::{
        Client,
        hub::{Hub, HubStatus},
        tests::{blocked_response, common, gate, latch_while_starting, wait},
    };

    #[test]
    fn a_latched_readiness_survives_a_transient_error_until_sign_in_needed() {
        let gate = gate();
        let handler_gate = gate.clone();
        let calls = AtomicUsize::new(0);
        let mock = Mock::new(move |request| match calls.fetch_add(1, Ordering::SeqCst) {
            0 => blocked_response(&handler_gate, 503),
            1 => (401, String::new()),
            _ => common(request),
        });
        let client = Client::loopback(&format!("{}/api", mock.base_url()), None)
            .unwrap()
            .without_live();
        let hub = Hub::from_client(client, crate::PROFILE_NAME);

        latch_while_starting(&hub, &gate, || true);

        wait(&hub, |snapshot| {
            matches!(snapshot.status(), HubStatus::Error(_))
        });
        retry_catalogue(&hub);

        let connected = wait(&hub, |snapshot| snapshot.status() == &HubStatus::Ready);
        assert!(connected.me().is_some());
        hub.stop();
    }

    #[test]
    fn a_signal_after_a_transient_error_is_latched_for_the_next_bootstrap() {
        let calls = AtomicUsize::new(0);
        let mock = Mock::new(move |request| match calls.fetch_add(1, Ordering::SeqCst) {
            0 => (503, String::new()),
            1 => (401, String::new()),
            _ => common(request),
        });
        let client = Client::loopback(&format!("{}/api", mock.base_url()), None)
            .unwrap()
            .without_live();
        let hub = Hub::from_client(client, crate::PROFILE_NAME);

        wait(&hub, |snapshot| {
            matches!(snapshot.status(), HubStatus::Error(_))
        });
        // The retry is still available, so the hub has never reached Ready;
        // the signal must be held for the next bootstrap.
        hub.reconnect_when(|| true);
        retry_catalogue(&hub);

        let connected = wait(&hub, |snapshot| snapshot.status() == &HubStatus::Ready);
        assert!(connected.me().is_some());
        hub.stop();
    }

    fn retry_catalogue(hub: &Hub) {
        let shared = &hub.0;
        let mut state = super::lock(&shared.state);
        assert!(shared.retry_catalogue(&mut state));
    }
}

#[cfg(test)]
mod access_tests {
    use super::{Project, same_project_access};
    use serde_json::json;

    fn project(editable: bool) -> Project {
        serde_json::from_value(json!({
            "id": "project-fixture",
            "key": "FIX",
            "name": "Fixture project",
            "defaultStateId": "todo",
            "access": { "source": "direct", "canEditWork": editable }
        }))
        .unwrap()
    }

    #[test]
    fn revalidation_detects_demotion_and_revocation() {
        let contributor = [project(true)];
        assert!(same_project_access(&contributor, &[project(true)]));
        assert!(!same_project_access(&contributor, &[project(false)]));
        assert!(!same_project_access(&contributor, &[]));
    }
}
