use super::{Rows, document};

#[test]
fn retained_run_round_trips_only_for_its_bound_account() {
    let mut run = crate::test_support::run("example/repository");
    run.key = "example/repository#run#1".into();
    run.sections = vec![("Commit".into(), "Add the simulator".into())];
    let stored = document(&run, "workflow-run", "scope-a", 100).unwrap();
    assert_eq!(stored.navigation, run.key);
    assert_eq!(stored.body, "Add the simulator");

    let mut held = Rows::default();
    held.restore(&stored, "scope-b");
    assert!(held.into_result(&run.repo).is_none());

    let mut held = Rows::default();
    held.restore(&stored, "scope-a");
    let result = held.into_result(&run.repo).unwrap();
    let restored = result.runs.unwrap();
    let target = restored[0].run.as_ref().unwrap();
    assert_eq!(target.id, 1);
    assert_eq!(target.repo, "example/repository");
}
