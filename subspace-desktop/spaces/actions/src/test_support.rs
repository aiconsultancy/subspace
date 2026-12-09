//! Fixture records shared by the board's tests.

use std::sync::{Mutex, MutexGuard};

use crate::{
    load::mapping,
    model::{Record, RunFacts, RunTarget},
};

/// Serialises the tests that read or write the search visibility in
/// `search_cache::access`, which is process-wide while each test runs its own
/// app. Loading a board there rebinds it, so without this a load in one test
/// changes what another test searches.
static SEARCH_VISIBILITY: Mutex<()> = Mutex::new(());

/// Holds the search visibility still for a test that loads the board or
/// asserts on its cached records.
pub(crate) fn search_visibility() -> MutexGuard<'static, ()> {
    SEARCH_VISIBILITY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A successful `CI` run on `main` by `ann` in `repo`.
pub(crate) fn run(repo: &str) -> Record {
    let mut record = mapping::notice(repo, "run-1", "CI");
    record.status = "success".into();
    record.run = Some(RunTarget {
        repo: repo.into(),
        id: 1,
        workflow_id: 2,
        workflow: "CI".into(),
        path: String::new(),
        sha: String::new(),
        branch: "main".into(),
        actor: "ann".into(),
        attempt: 1,
    });
    record.facts = Some(RunFacts {
        event: "push".into(),
        age: "4h".into(),
        started: String::new(),
        review: None,
    });
    record
}
