use super::{Served, common_path, connected, detail, page, reread, wait};
use crate::hub::IssueSnapshot;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use subspace_framework::client_test_support::Mock;

#[test]
fn legacy_detail_can_retry_a_failed_first_relation_page() {
    let fail = Arc::new(AtomicBool::new(true));
    let fail_read = fail.clone();
    let mock = Mock::new(move |request| match request.path.as_str() {
        "/api/v1/issues/SUB-1" => {
            let mut issue = detail("1");
            issue["relations"] = Value::Null;
            (200, issue.to_string())
        }
        "/api/v1/issues/SUB-1/relations?limit=20" => {
            if fail_read.load(Ordering::SeqCst) {
                (503, "{}".into())
            } else {
                (200, page(vec![Served::relation("21")], Some("r-1")))
            }
        }
        path => common_path(path),
    });
    let hub = connected(&mock);
    let unavailable = wait(&hub, |snapshot| {
        snapshot
            .issue()
            .is_some_and(IssueSnapshot::relations_failed)
    });
    assert!(unavailable.issue().unwrap().detail().is_some());

    fail.store(false, Ordering::SeqCst);
    hub.load_more_relations().unwrap();
    let loaded = wait(&hub, |snapshot| {
        snapshot
            .issue()
            .unwrap()
            .detail()
            .unwrap()
            .relations
            .is_some()
    });
    let issue = loaded.issue().unwrap();
    let relations = issue.detail().unwrap().relations.as_ref().unwrap();
    assert_eq!(relations.items[0].issue.fields.id, "21");
    assert_eq!(relations.next_cursor.as_deref(), Some("r-1"));
    assert!(!issue.relations_failed());
    hub.stop();
}

#[test]
fn legacy_refresh_updates_the_issue_while_retaining_an_empty_page_on_failure() {
    let fail = Arc::new(AtomicBool::new(false));
    let fail_read = fail.clone();
    let mock = Mock::new(move |request| match request.path.as_str() {
        "/api/v1/issues/SUB-1" => {
            let mut issue = detail("1");
            issue.as_object_mut().unwrap().remove("relations");
            if fail_read.load(Ordering::SeqCst) {
                issue["title"] = "Read during the relations outage".into();
            }
            (200, issue.to_string())
        }
        "/api/v1/issues/SUB-1/relations?limit=20" => {
            if fail_read.load(Ordering::SeqCst) {
                (503, "{}".into())
            } else {
                (200, page(vec![], None))
            }
        }
        path => common_path(path),
    });
    let hub = connected(&mock);
    wait(&hub, |snapshot| {
        snapshot
            .issue()
            .unwrap()
            .detail()
            .unwrap()
            .relations
            .is_some()
    });
    fail.store(true, Ordering::SeqCst);
    reread(&hub);
    let snapshot = wait(&hub, |snapshot| {
        snapshot
            .issue()
            .is_some_and(IssueSnapshot::relations_failed)
    });
    let issue = snapshot.issue().unwrap();
    let relations = issue.detail().unwrap().relations.as_ref().unwrap();
    assert!(relations.items.is_empty());
    assert!(!issue.relations_loading());
    assert!(issue.relations_first_page_failed());
    assert_eq!(
        issue.detail().unwrap().fields.title,
        "Read during the relations outage"
    );
    fail.store(false, Ordering::SeqCst);
    hub.load_more_relations().unwrap();
    wait(&hub, |snapshot| {
        let issue = snapshot.issue().unwrap();
        !issue.relations_failed() && !issue.relations_loading()
    });
    hub.stop();
}

#[test]
fn two_relation_kinds_to_the_same_issue_survive_continuation_and_refresh() {
    let mock = Mock::new(|request| {
        let path = request.path.split('?').next().unwrap();
        match path {
            "/api/v1/issues/SUB-1" => {
                let mut issue = detail("1");
                issue["relations"] =
                    json!({"items": [Served::relation("21")], "nextCursor": "r-1"});
                (200, issue.to_string())
            }
            "/api/v1/issues/SUB-1/relations" => {
                assert!(request.path.contains("cursor=r-1"));
                let mut other_kind = Served::relation("21");
                other_kind["kind"] = "relatedTo".into();
                (200, page(vec![Served::relation("21"), other_kind], None))
            }
            _ => common_path(path),
        }
    });
    let hub = connected(&mock);
    let kinds = |snapshot: &crate::hub::HubSnapshot| {
        let detail = snapshot.issue().unwrap().detail().unwrap();
        let relations = detail.relations.as_ref().unwrap();
        relations
            .items
            .iter()
            .map(|relation| relation.kind.clone())
            .collect::<Vec<_>>()
    };
    hub.load_more_relations().unwrap();
    let snapshot = wait(&hub, |snapshot| kinds(snapshot).len() == 2);
    assert_eq!(kinds(&snapshot), ["blocks", "relatedTo"]);
    reread(&hub);
    assert_eq!(kinds(&hub.snapshot()), ["blocks", "relatedTo"]);
    hub.stop();
}
