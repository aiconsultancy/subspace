use serde_json::json;
use subspace_client_fleet::{
    Error,
    model::{CrewMember, PullRequest},
};

use super::super::state::Field;
use super::{DetailState, Roster, member};

#[test]
fn a_formerly_omitted_project_keeps_checkout_and_pr_together() {
    for (checked_at, has_pr, branch) in [
        (3, true, "new-maps"),
        (3, false, "new-maps"),
        (2, false, "new-maps"),
        (1, true, "new-maps"),
        (3, false, "old-maps"),
    ] {
        assert_formerly_omitted_project(checked_at, has_pr, branch);
    }
}

fn assert_formerly_omitted_project(checked_at: i64, has_pr: bool, branch: &str) {
    let mut start = member("first", "Starting", 1);
    start.contexts[0].current.as_mut().unwrap().updated_at = Some(1);
    let mut state = DetailState::new(Roster::Partial(Box::new(start.clone())), 0);
    let read = state.begin().unwrap();
    let mut held = start.clone();
    held.contexts[0].current.as_mut().unwrap().progress = "Full chart progress".into();
    let mut maps = member("old-maps-task", "Full older maps progress", 2)
        .contexts
        .remove(0);
    maps.project = Some("maps".into());
    maps.current.as_mut().unwrap().updated_at = Some(2);
    maps.git.as_mut().unwrap().branch = Some("old-maps".into());
    maps.pull_request = Some(maps_pr(41));
    held.contexts.push(maps.clone());
    state.finish(read, Ok(held.clone()));

    let task = maps.current.as_mut().unwrap();
    task.id = "new-maps-task".into();
    task.updated_at = Some(3);
    task.progress = "🌊".repeat(400);
    let git = maps.git.as_mut().unwrap();
    git.branch = Some(branch.into());
    git.checked_at = checked_at;
    maps.pull_request = has_pr.then(|| maps_pr(42));
    maps.pull_request_known = true;
    start.contexts.push(maps.clone());
    assert!(state.update(Roster::Partial(Box::new(start)), 0));

    let checkout = if checked_at > 2 && branch == "new-maps" {
        &maps
    } else {
        &held.contexts[1]
    };
    let assert_shown = |state: &DetailState| {
        let (shown, _, previews) = state.shown(true, Default::default());
        let shown = shown.unwrap();
        assert_eq!(shown.contexts[0].current, held.contexts[0].current);
        let shown_maps = &shown.contexts[1];
        assert_eq!(shown_maps.current, maps.current);
        assert!(previews.fields(Some("maps")).contains(Field::Progress));
        assert_eq!(shown_maps.pull_request, checkout.pull_request);
        assert_eq!(shown_maps.pull_request_known, checkout.pull_request_known);
        assert_eq!(shown_maps.git, checkout.git);
    };
    assert_shown(&state);
    let follow_up = state.begin().expect("assignment change queues a reread");
    state.finish(follow_up, Err(Error::InvalidResponse));
    assert_shown(&state);
}

fn maps_pr(number: u64) -> PullRequest {
    let mut pr = PullRequest::default();
    pr.number = number;
    pr.url = format!("https://github.com/example/maps/pull/{number}");
    pr
}

#[test]
fn a_newer_checkout_can_return_to_the_branch_seen_at_admission() {
    let (mut admission, mut state) = admitted_chart("Starting");
    let read = state.begin().unwrap();
    let mut fetched = admission.clone();
    let git = fetched.contexts[0].git.as_mut().unwrap();
    git.branch = Some("harbour".into());
    git.checked_at = 3;
    fetched.contexts[0].pull_request = Some(maps_pr(42));
    state.finish(read, Ok(fetched.clone()));

    let mut intermediate = admission.clone();
    let git = intermediate.contexts[0].git.as_mut().unwrap();
    git.branch = Some("soundings".into());
    git.checked_at = 2;
    assert!(state.update(Roster::Present(Box::new(intermediate)), 0));
    assert_eq!(
        state.shown(true, Default::default()).0.unwrap().contexts,
        fetched.contexts
    );

    admission.contexts[0].git.as_mut().unwrap().checked_at = 4;
    assert!(state.update(Roster::Present(Box::new(admission.clone())), 0));
    assert_eq!(
        state.shown(true, Default::default()).0.unwrap().contexts,
        admission.contexts
    );
}

#[test]
fn pull_requests_with_the_same_number_in_different_repositories_do_not_mix() {
    let mut roster = member("first", "Checking…", 1);
    roster.contexts[0].pull_request = Some(
        serde_json::from_value(json!({
            "number": 41, "url": "https://github.com/example/chart/pull/41",
            "title": "Chart the coast", "state": "open", "checks": "passing"
        }))
        .unwrap(),
    );
    roster.contexts[0].pull_request_known = true;
    let mut state = DetailState::new(Roster::Present(Box::new(roster.clone())), 0);
    let read = state.begin().unwrap();
    let mut full = roster.clone();
    let pr = full.contexts[0].pull_request.as_mut().unwrap();
    pr.url = "https://github.com/example/harbour/pull/41".into();
    pr.title = "Mark the harbour".into();
    pr.state = "draft".into();
    full.contexts[0].pull_request_known = false;
    state.finish(read, Ok(full));
    roster.contexts[0].pull_request.as_mut().unwrap().checks = "running".into();
    let expected = roster.contexts[0].clone();
    assert!(state.update(Roster::Present(Box::new(roster)), 0));
    let shown = state.shown(true, Default::default()).0.unwrap();
    assert_eq!(shown.contexts[0].pull_request, expected.pull_request);
    assert!(shown.contexts[0].pull_request_known);
}

#[test]
fn a_new_base_keeps_the_counts_and_error_from_that_observation() {
    let mut roster = member("first", "Checking…", 1);
    let git = roster.contexts[0].git.as_mut().unwrap();
    git.base = Some("origin/main".into());
    git.ahead = Some(2);
    git.behind = Some(3);
    git.changed_files = Some(4);
    let mut state = DetailState::new(Roster::Present(Box::new(roster.clone())), 0);
    let read = state.begin().unwrap();
    let mut full = roster.clone();
    let git = full.contexts[0].git.as_mut().unwrap();
    git.ahead = Some(8);
    git.behind = Some(9);
    git.changed_files = Some(10);
    git.error = Some("Could not compare revisions.".into());
    state.finish(read, Ok(full));
    let git = roster.contexts[0].git.as_mut().unwrap();
    git.base = Some("origin/stable".into());
    git.checked_at = 2;
    let expected = git.clone();
    assert!(state.update(Roster::Present(Box::new(roster)), 0));
    assert_eq!(
        state.shown(true, Default::default()).0.unwrap().contexts[0]
            .git
            .as_ref(),
        Some(&expected)
    );
}

#[test]
fn a_checkout_change_discards_the_full_detail_pull_request_and_lookup() {
    let (mut roster, mut state) = admitted_chart("Checking…");
    let read = state.begin().unwrap();
    let mut full = roster.clone();
    full.contexts[0].pull_request = Some(
        serde_json::from_value(json!({
            "number": 41, "url": "https://github.com/example/chart/pull/41"
        }))
        .unwrap(),
    );
    full.contexts[0].pull_request_known = true;
    state.finish(read, Ok(full));
    roster.contexts[0].git.as_mut().unwrap().branch = Some("harbour".into());
    assert!(state.update(Roster::Present(Box::new(roster)), 0));
    let shown = state.shown(true, Default::default()).0.unwrap();
    assert!(shown.contexts[0].pull_request.is_none());
    assert!(!shown.contexts[0].pull_request_known);
}

fn admitted_chart(progress: &str) -> (CrewMember, DetailState) {
    let mut roster = member("first", progress, 1);
    roster.contexts[0].git.as_mut().unwrap().branch = Some("chart".into());
    let state = DetailState::new(Roster::Present(Box::new(roster.clone())), 0);
    (roster, state)
}

#[test]
fn a_roster_update_keeps_pull_request_facts_together() {
    let mut roster = member("first", "Checking…", 1);
    roster.contexts[0].pull_request = Some(
        serde_json::from_value(json!({
            "number": 41, "url": "https://github.com/example/chart/pull/41",
            "title": "Chart the coast", "state": "draft", "checks": "running"
        }))
        .unwrap(),
    );
    let mut state = DetailState::new(Roster::Present(Box::new(roster.clone())), 0);
    let read = state.begin().unwrap();
    let mut full = roster.clone();
    let pr = full.contexts[0].pull_request.as_mut().unwrap();
    pr.number = 42;
    pr.url = "https://github.com/example/chart/pull/42".into();
    pr.title = "Chart the harbour".into();
    pr.checks = "none".into();
    state.finish(read, Ok(full));
    assert_eq!(
        state.shown(true, Default::default()).0.unwrap().contexts[0]
            .pull_request
            .as_ref()
            .unwrap()
            .number,
        42
    );

    let pr = roster.contexts[0].pull_request.as_mut().unwrap();
    pr.title = "Chart more of the coast".into();
    pr.state = "open".into();
    pr.checks = "passing".into();
    let expected = pr.clone();
    assert!(state.update(Roster::Present(Box::new(roster)), 0));
    assert_eq!(
        state.shown(true, Default::default()).0.unwrap().contexts[0]
            .pull_request
            .as_ref(),
        Some(&expected)
    );
}

#[test]
fn a_roster_update_keeps_git_checkout_facts_together() {
    let mut roster = member("first", "Checking…", 1);
    roster.contexts[0].git = Some(
        serde_json::from_value(json!({
            "repository": "example/chart", "branch": "chart-coast", "head": "123abcd",
            "base": "origin/main", "ahead": 1, "changedFiles": 0, "checkedAt": 1
        }))
        .unwrap(),
    );
    for field in ["repository", "branch", "head"] {
        let mut state = DetailState::new(Roster::Present(Box::new(roster.clone())), 0);
        let read = state.begin().unwrap();
        let mut full = roster.clone();
        let git = full.contexts[0].git.as_mut().unwrap();
        match field {
            "repository" => git.repository = Some("example/harbour".into()),
            "branch" => git.branch = Some("chart-coast-harbour".into()),
            "head" => git.head = Some("456abcd".into()),
            _ => unreachable!(),
        }
        git.base = Some("origin/stable".into());
        state.finish(read, Ok(full));
        assert_eq!(
            state.shown(true, Default::default()).0.unwrap().contexts[0]
                .git
                .as_ref()
                .unwrap()
                .base
                .as_deref(),
            Some("origin/stable")
        );

        let mut latest = roster.clone();
        let git = latest.contexts[0].git.as_mut().unwrap();
        git.ahead = Some(2);
        git.changed_files = Some(3);
        git.checked_at = 2;
        assert!(state.update(Roster::Present(Box::new(latest.clone())), 0));
        assert_eq!(
            state.shown(true, Default::default()).0.unwrap().contexts[0].git,
            latest.contexts[0].git,
            "{field}"
        );
    }
}
