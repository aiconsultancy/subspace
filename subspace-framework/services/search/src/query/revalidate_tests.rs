use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use crate::{
    Document, Hit, IndexMetadata, Policy, Reference, ReferenceIdentity, ReferenceMatch,
    RelatedQuery, Scope, Service, Target, database,
};

use super::revalidate::{BoardSnapshot, revalidate_with_revisions};

fn scope(board: &str) -> Scope {
    Scope {
        app: "app".into(),
        board: board.into(),
        account: "acct".into(),
        endpoint: "https://example.com".into(),
        tenant: "tenant".into(),
    }
}

fn doc(id: &str, title: &str) -> Document {
    Document {
        id: id.into(),
        kind: "item".into(),
        title: title.into(),
        body: format!("body for {title}"),
        metadata: String::new(),
        url: None,
        navigation: String::new(),
        payload: None,
        refreshed_at: crate::now(),
        parent_id: None,
    }
}

fn board_snapshot(service: &Service, board: &str, refreshed_at: i64) -> BoardSnapshot {
    let store = service.lock_store(board).unwrap();
    let (_, generation) = database::selected(&store.connection).unwrap();
    let observed = store.revision.observed();
    BoardSnapshot {
        generation,
        observed,
        earliest_expiry: refreshed_at + 86_400,
        latest_refreshed: refreshed_at,
    }
}

fn make_hit(scope: &Scope, document: Document) -> Hit {
    Hit {
        target: Target {
            scope: scope.clone(),
            id: document.id.clone(),
        },
        document,
        excerpt: String::new(),
        score: 1.0,
    }
}

fn open_two_boards(path: std::path::PathBuf) -> Service {
    Service::open(path, "app".into(), vec!["alpha".into(), "beta".into()]).unwrap()
}

fn upsert_one(service: &Service, scope: &Scope, document: &Document) {
    service
        .upsert(scope, std::slice::from_ref(document))
        .unwrap();
}

fn setup_two_boards() -> (tempfile::TempDir, Service, Scope, Scope) {
    let dir = tempfile::tempdir().unwrap();
    let service = open_two_boards(dir.path().join("search"));
    let (alpha, beta) = (scope("alpha"), scope("beta"));
    let enabled = Policy {
        enabled: true,
        ..Policy::default()
    };
    for (name, board_scope) in [("alpha", &alpha), ("beta", &beta)] {
        service.set_policy(name, enabled.clone()).unwrap();
        service.activate(board_scope).unwrap();
    }
    (dir, service, alpha, beta)
}

#[test]
fn revalidate_without_revisions_returns_sql_validated_hits_and_drops_stale_ones() {
    let (_dir, service, alpha, _) = setup_two_boards();
    let kept_doc = doc("a-1", "kept");
    let stale_doc = doc("a-2", "before update");
    service
        .upsert(&alpha, &[kept_doc.clone(), stale_doc.clone()])
        .unwrap();
    let snapshots = BTreeMap::from([(
        "alpha".into(),
        board_snapshot(&service, "alpha", kept_doc.refreshed_at),
    )]);
    let mut updated = doc("a-2", "after update");
    updated.refreshed_at = stale_doc.refreshed_at;
    service.upsert(&alpha, &[updated]).unwrap();
    let hits = vec![make_hit(&alpha, kept_doc), make_hit(&alpha, stale_doc)];

    let validated = revalidate_with_revisions(&service, &hits, &snapshots, false).unwrap();
    let ids: Vec<&str> = validated.iter().map(|h| h.target.id.as_str()).collect();
    assert_eq!(ids, ["a-1"]);

    service.remove(&alpha, &["a-2".into()]).unwrap();
    assert!(
        revalidate_with_revisions(&service, &hits, &snapshots, false)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn revalidate_keeps_sql_validated_hits_when_writer_flag_stays_set() {
    let (_dir, service, alpha, _) = setup_two_boards();
    let kept_doc = doc("a-1", "survives active writer");
    upsert_one(&service, &alpha, &kept_doc);
    let snapshots = BTreeMap::from([(
        "alpha".into(),
        board_snapshot(&service, "alpha", kept_doc.refreshed_at),
    )]);
    let revision = service.revision("alpha").unwrap();
    let _stuck_writer = crate::revision::Mutation::begin(revision);

    let validated =
        revalidate_with_revisions(&service, &[make_hit(&alpha, kept_doc)], &snapshots, true)
            .unwrap();
    assert_eq!(validated.len(), 1);
    assert_eq!(validated[0].target.id, "a-1");
}

#[test]
fn multi_board_revalidation_drops_board_cleared_while_another_board_rechecks() {
    let (_dir, service, alpha, beta) = setup_two_boards();
    let (a_doc, b_doc) = (doc("a-1", "alpha item"), doc("b-1", "beta item"));
    upsert_one(&service, &alpha, &a_doc);
    upsert_one(&service, &beta, &b_doc);
    let mut b_snap = board_snapshot(&service, "beta", b_doc.refreshed_at);
    b_snap.observed = b_snap.observed.wrapping_sub(1);
    let snapshots = BTreeMap::from([
        (
            "alpha".into(),
            board_snapshot(&service, "alpha", a_doc.refreshed_at),
        ),
        ("beta".into(), b_snap),
    ]);
    let hits = vec![make_hit(&alpha, a_doc), make_hit(&beta, b_doc)];

    let held_beta = service.lock_store("beta").unwrap();
    let worker_service = service.clone();
    let handle = std::thread::spawn(move || {
        revalidate_with_revisions(&worker_service, &hits, &snapshots, true)
    });
    std::thread::sleep(Duration::from_millis(25));
    service.clear("alpha").unwrap();
    drop(held_beta);

    let validated = handle.join().unwrap().unwrap();
    let ids: Vec<&str> = validated.iter().map(|h| h.target.id.as_str()).collect();
    assert_eq!(ids, ["b-1"]);
}

#[test]
fn sources_and_read_recheck_board_visibility_after_store_lock() {
    let (_dir, service, alpha, _) = setup_two_boards();
    let a_doc = doc("a-1", "hidden while blocked");
    upsert_one(&service, &alpha, &a_doc);
    let target = Target {
        scope: alpha,
        id: "a-1".into(),
    };

    let held_alpha = service.lock_store("alpha").unwrap();
    let (src_service, read_service, read_target) =
        (service.clone(), service.clone(), target.clone());
    let src_handle = std::thread::spawn(move || src_service.sources());
    let read_handle = std::thread::spawn(move || read_service.read(&read_target));
    std::thread::sleep(Duration::from_millis(25));
    service
        .set_active_boards(BTreeSet::from(["beta".into()]))
        .unwrap();
    drop(held_alpha);

    let sources = src_handle.join().unwrap().unwrap();
    assert!(sources.iter().all(|source| source.board != "alpha"));
    assert!(read_handle.join().unwrap().unwrap().is_none());
}

fn wait_locked(service: &Service, board: &str) {
    for _ in 0..80 {
        if service.is_store_locked(board) {
            return;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    panic!("expected {board} store lock to be held");
}

#[test]
fn metadata_write_advances_revision_and_related_locks_boards_atomically() {
    let (_dir, service, alpha, _beta) = setup_two_boards();
    let a_doc = doc("a-1", "alpha item");
    service
        .upsert(&alpha, std::slice::from_ref(&a_doc))
        .unwrap();
    let reference = ReferenceIdentity::repository("acme/app").unwrap();
    let before = service.revision("alpha").unwrap().observed();
    let meta = IndexMetadata {
        project: None,
        references: vec![Reference {
            identity: reference.clone(),
            relation_type: "touches".into(),
            matched: ReferenceMatch::Exact,
        }],
    };
    service.index_metadata(&alpha, "a-1", &meta).unwrap();
    if crate::revision::Revision::SUPPORTED {
        assert_ne!(before, service.revision("alpha").unwrap().observed());
    }

    let query = RelatedQuery {
        limit: 10,
        ..RelatedQuery::default()
    };
    let held_beta = service.lock_store("beta").unwrap();
    let rel_service = service.clone();
    let (rel_ref, rel_query) = (reference.clone(), query.clone());
    let rel_handle = std::thread::spawn(move || rel_service.related_items(&rel_ref, &rel_query));
    wait_locked(&service, "alpha");

    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let (clear_service, clear_scope) = (service.clone(), alpha.clone());
    let write_handle = std::thread::spawn(move || {
        clear_service
            .index_metadata(&clear_scope, "a-1", &IndexMetadata::default())
            .unwrap();
        let _ = done_tx.send(());
    });
    assert!(done_rx.recv_timeout(Duration::from_millis(40)).is_err());
    drop(held_beta);
    assert_eq!(rel_handle.join().unwrap().unwrap().len(), 1);
    write_handle.join().unwrap();
    assert!(
        service
            .related_items(&reference, &query)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn independent_service_cannot_clear_alpha_while_revalidation_waits_on_beta() {
    let (dir, service_a, alpha, beta) = setup_two_boards();
    let service_b = open_two_boards(dir.path().join("search"));
    let (a_doc, b_doc) = (doc("a-1", "shared term"), doc("b-1", "shared term"));
    upsert_one(&service_a, &alpha, &a_doc);
    upsert_one(&service_a, &beta, &b_doc);
    let snapshots = BTreeMap::from([
        (
            "alpha".into(),
            board_snapshot(&service_a, "alpha", a_doc.refreshed_at),
        ),
        (
            "beta".into(),
            board_snapshot(&service_a, "beta", b_doc.refreshed_at),
        ),
    ]);
    let hits = vec![make_hit(&alpha, a_doc), make_hit(&beta, b_doc)];

    let mut beta_guard = service_b.lock_store("beta").unwrap();
    let beta_tx = beta_guard
        .connection
        .transaction_with_behavior(rusqlite::TransactionBehavior::Exclusive)
        .unwrap();
    let rev_service = service_a.clone();
    let rev_handle = std::thread::spawn(move || {
        revalidate_with_revisions(&rev_service, &hits, &snapshots, false)
    });
    wait_alpha_sql_shared_lock(&service_b);

    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let clear_service = service_b.clone();
    let clear_handle = std::thread::spawn(move || {
        clear_service.clear("alpha").unwrap();
        let _ = done_tx.send(());
    });
    wait_locked(&service_b, "alpha");
    assert!(done_rx.recv_timeout(Duration::from_millis(60)).is_err());
    drop(beta_tx);
    drop(beta_guard);
    assert_eq!(rev_handle.join().unwrap().unwrap().len(), 2);
    clear_handle.join().unwrap();
}

fn wait_alpha_sql_shared_lock(service_b: &Service) {
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        let mut guard = service_b.lock_store("alpha").unwrap();
        guard.connection.busy_timeout(Duration::ZERO).unwrap();
        let acquired_exclusive = guard
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Exclusive)
            .is_ok();
        guard
            .connection
            .busy_timeout(Duration::from_secs(2))
            .unwrap();
        drop(guard);
        if !acquired_exclusive {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "revalidation must acquire alpha's SQLite shared snapshot while waiting on beta"
        );
        std::thread::sleep(Duration::from_millis(2));
    }
}
