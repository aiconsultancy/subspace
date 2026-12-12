//! Response-size budgets captured per crew read.

use std::time::Duration;

use subspace_client_fleet::{
    Error, crew_detail_json_limit,
    model::{CrewContext, CrewMember},
};

use super::super::state::Field;
use super::{DetailState, Roster, assert_progress, member, roster};

#[test]
fn an_over_cap_reply_shows_only_the_marked_roster_and_does_not_poll() {
    let progress = "🌊".repeat(400);
    let mut state = DetailState::new(Roster::Partial(Box::new(member("first", &progress, 1))), 0);
    let first = state.begin().unwrap();
    assert!(first.partial);
    state.finish(first, Ok(member("first", "Earlier full text", 1)));
    state.rearm();
    let read = state.begin().unwrap();
    assert!(state.update(Roster::Partial(Box::new(two_contexts(&progress))), 0));
    state.finish(read, Err(Error::CrewDetailTooLarge));

    let (shown, note, previews) = state.shown(true, Default::default());
    assert_eq!(shown.unwrap().current_task().unwrap().progress, progress);
    assert!(previews.fields(Some("chart")).contains(Field::Progress));
    assert_eq!(
        note.as_deref(),
        Some(
            "Stargate's crew member detail reply was larger than any valid reply. Showing the ship's roster data."
        )
    );
    assert_eq!(state.retry_delay(), None);
    assert_eq!(state.begin(), None);
}

#[test]
fn a_roster_that_becomes_partial_rearms_only_a_size_limited_read() {
    for partial_during_read in [false, true] {
        for error in [Error::CrewDetailOverRosterLimit, Error::InvalidResponse] {
            let mut state = DetailState::new(roster("first", "Working…", 1), 0);
            let first = state.begin().unwrap();
            assert!(!first.partial);
            let partial = Roster::Partial(Box::new(member("first", "Working…", 1)));
            if partial_during_read {
                assert!(state.update(partial, 0));
                state.finish(first, Err(error));
            } else {
                state.finish(first, Err(error));
                assert!(state.update(partial, 0));
            }
            assert_eq!(
                state.begin().map(|read| read.partial),
                (error == Error::CrewDetailOverRosterLimit).then_some(true)
            );
        }
    }
}

#[test]
fn a_growing_crew_cap_gets_one_follow_up_without_general_invalid_response_retries() {
    let full = "Sailing north beyond the markers. ".repeat(1000);
    for outcome in [Ok(two_contexts(&full)), Err(Error::InvalidResponse)] {
        let mut state = DetailState::new(roster("first", "Working…", 1), 0);
        let flight = state.begin().unwrap();
        assert!(state.update(Roster::Present(Box::new(two_contexts("Working…"))), 0));
        assert_eq!(state.begin(), None, "no concurrent crew read");
        state.finish(flight, Err(Error::InvalidResponse));
        assert_eq!(state.retry_delay(), None);
        let follow_up = state.begin().expect("the larger cap needs one follow-up");
        assert_eq!(state.begin(), None, "the follow-up is in flight");
        let expected = if outcome.is_ok() { &full } else { "Working…" };
        state.finish(follow_up, outcome);
        assert_progress(&state, expected);
        assert_eq!(state.retry_delay(), None);
        assert_eq!(state.begin(), None, "no retry at the same cap");
    }
}

#[test]
fn a_successful_fallback_that_covers_the_grown_cap_does_not_reread() {
    let initial_cap = crew_detail_json_limit(1);
    let fallback_cap = crew_detail_json_limit(9);
    for (used_cap, updated_task, expect_read) in [
        (fallback_cap, false, false),
        (initial_cap, false, true),
        (fallback_cap, true, true),
    ] {
        let mut state =
            DetailState::new(Roster::Partial(Box::new(member("first", "Working…", 1))), 0);
        let read = state.begin().unwrap();
        assert!(read.partial);
        assert_eq!(crew_detail_json_limit(read.contexts), initial_cap);
        let mut feed = two_contexts("Working…");
        if updated_task {
            feed.contexts[0].current.as_mut().unwrap().updated_at = Some(2);
        }
        assert!(state.update(Roster::Partial(Box::new(feed)), 0));
        let mut reply = two_contexts("Full chart progress");
        reply.contexts[1].recent_count = 3;
        state.finish_with_limit(read, Ok(reply.clone()), used_cap);
        let (shown, note, _) = state.shown(true, Default::default());
        assert_eq!(note, None, "the fallback succeeded");
        assert_eq!(shown.unwrap().contexts[1], reply.contexts[1]);
        assert_eq!(
            state.begin().map(|read| read.contexts),
            expect_read.then_some(2),
            "used cap: {used_cap}, updated task: {updated_task}"
        );
    }
}

#[test]
fn a_cap_that_grows_after_a_size_failure_gets_one_follow_up() {
    let mut crew = two_contexts("Working…");
    let mut state = DetailState::new(Roster::Present(Box::new(crew.clone())), 0);
    let first = state.begin().unwrap();
    assert_eq!(crew_detail_json_limit(first.contexts), 32 << 20);
    state.finish(first, Err(Error::CrewDetailOverRosterLimit));
    assert_eq!(state.begin(), None);

    crew.contexts.push(idle_context("maps"));
    assert!(state.update(Roster::Present(Box::new(crew.clone())), 0));
    let follow_up = state.begin().expect("the cap grew after the failure");
    assert_eq!(crew_detail_json_limit(follow_up.contexts), 64 << 20);
    assert_eq!(state.begin(), None);
    state.finish(follow_up, Err(Error::CrewDetailOverRosterLimit));
    assert_eq!(state.begin(), None);
    assert_eq!(state.retry_delay(), None);

    crew.contexts.push(idle_context("charts"));
    assert_eq!(crew_detail_json_limit(crew.contexts.len()), 64 << 20);
    assert!(state.update(Roster::Present(Box::new(crew)), 0));
    assert_eq!(
        state.begin(),
        None,
        "more contexts at the same cap do not reread"
    );
}

fn two_contexts(progress: &str) -> CrewMember {
    let mut crew = member("first", progress, 1);
    crew.contexts.push(idle_context("harbour"));
    crew
}

fn idle_context(project: &str) -> CrewContext {
    let mut idle = CrewContext::default();
    idle.project = Some(project.into());
    idle
}

#[test]
fn each_crew_cap_uses_its_own_roster_snapshot() {
    let mut state = DetailState::new(roster("first", "Working…", 1), 0);
    let flight = state.begin().unwrap();
    assert!(state.update(Roster::Present(Box::new(two_contexts("Working…"))), 0));
    state.finish(flight, Err(Error::Busy(Some(31))));
    assert_eq!(
        state.begin(),
        None,
        "Retry-After still holds the larger read"
    );
    assert_eq!(state.retry_delay(), Some(Duration::from_secs(31)));
    state.retry_elapsed();
    let follow_up = state
        .begin()
        .expect("read at the larger cap after the hold");
    assert_eq!(crew_detail_json_limit(flight.contexts), 16 << 20);
    assert_eq!(crew_detail_json_limit(follow_up.contexts), 32 << 20);
    state.finish(follow_up, Err(Error::NotFound));
    assert_eq!(state.begin(), None, "404 never polls");
}
