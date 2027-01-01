use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde_json::json;
use subspace_framework::client_test_support::{Mock, Request};
use subspace_framework::search::{Policy, Query, Ranking, Service};

use crate::native::test_lease;
use crate::tests::{common, decisions, detail, page, row};
use crate::{Client, DecisionQuery, IssueQuery, NativeLease, PageRequest};

use super::{Cache, Source, current_scope, project_access_changed};

thread_local! {
    pub(super) static SERVICE: RefCell<Option<Service>> = const { RefCell::new(None) };
}

/// The verified account belongs to the process: these tests take turns.
static TURN: Mutex<()> = Mutex::new(());

struct TestCache(PathBuf, #[allow(dead_code)] MutexGuard<'static, ()>);

impl Drop for TestCache {
    fn drop(&mut self) {
        test_lease::set(None);
        SERVICE.with(|slot| slot.replace(None));
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fixture(
    respond: impl Fn(&Request) -> (u16, String) + Send + Sync + 'static,
) -> (TestCache, Service, Mock, Client) {
    let turn = TURN.lock().unwrap_or_else(PoisonError::into_inner);
    let path = std::env::temp_dir().join(format!("subspace-cache-{}", uuid::Uuid::new_v4()));
    let temp = TestCache(path, turn);
    let sources = [Source::Issues, Source::Decisions, Source::Projects];
    let service = Service::open(
        temp.0.clone(),
        "test-app".into(),
        sources
            .iter()
            .map(|source| source.id().to_owned())
            .collect(),
    )
    .unwrap();
    for source in sources {
        service
            .offer_default(
                source.id(),
                Policy {
                    enabled: true,
                    ..Policy::default()
                },
            )
            .unwrap();
        service
            .set_hidden_scoped(source.id(), |scope, _| !current_scope(scope))
            .unwrap();
    }
    SERVICE.with(|slot| slot.replace(Some(service.clone())));
    let mock = Mock::new(respond);
    let generation = u64::from_be_bytes(uuid::Uuid::new_v4().as_bytes()[..8].try_into().unwrap());
    test_lease::set(Some(generation));
    let mut client = Client::loopback(&format!("{}/api", mock.base_url()), None).unwrap();
    client.native_lease = Some(NativeLease(Some(generation)));
    (temp, service, mock, client)
}

fn reply(request: &Request) -> (u16, String) {
    let path = request.path.split('?').next().unwrap();
    match path {
        "/api/v1/issues" if request.path.contains("q=oversized") => {
            (200, page(vec![row("9")], None))
        }
        "/api/v1/issues" => (200, page(vec![row("7")], None)),
        "/api/v1/issues/SUB-9" => {
            let mut item = detail("9");
            item["description"] = json!("A retained long note ".repeat(3000));
            (200, item.to_string())
        }
        "/api/v1/issues/SUB-7" => {
            let mut parent = detail("7");
            let mut child = row("8");
            child["title"] = json!("GitHub sign-in");
            child["parentId"] = json!("7");
            parent["children"] = json!({"items": [child], "nextCursor": null});
            (200, parent.to_string())
        }
        "/api/v1/decisions" => {
            let mut item = decisions::row();
            item["tags"] = json!(["release-train"]);
            (200, page(vec![item], None))
        }
        "/api/v1/decisions/00000000-0000-0000-0000-000000000001" => {
            let mut item = decisions::detail();
            item["tags"] = json!(["release-train"]);
            (200, item.to_string())
        }
        "/api/v1/projects/project-1" => (
            200,
            json!({
                "id": "project-1", "name": "Cabin instruments", "status": "started",
                "priority": 1, "archived": false, "version": 2,
                "description": "Aviator checklist"
            })
            .to_string(),
        ),
        "/api/v1/projects/project-1/milestones" => (
            200,
            page(
                vec![json!({
                    "id": "milestone-1", "name": "Install instruments", "status": "next",
                    "description": "Altimeter validation", "version": 1
                })],
                None,
            ),
        ),
        _ => common(request),
    }
}

fn hits(service: &Service, text: &str) -> Vec<subspace_framework::search::Hit> {
    let hits = service
        .search(&Query {
            text: text.into(),
            boards: Vec::new(),
            limit: 10,
            ranking: Ranking::Bm25,
        })
        .unwrap()
        .hits;
    assert!(
        hits.iter()
            .all(|hit| hit.document.payload.is_none() && service.shows(hit))
    );
    hits
}

fn assert_toolbar_queries(mock: &Mock) {
    let requests = mock.requests();
    assert!(
        requests
            .iter()
            .any(|request| request.path.starts_with("/api/v1/issues?")
                && request.path.contains("q=live+issue+filter"))
    );
    assert!(
        requests
            .iter()
            .any(|request| request.path.starts_with("/api/v1/decisions?")
                && request.path.contains("q=live+decision+filter"))
    );
}

fn assert_indexed(service: &Service, id: &str) {
    assert_eq!(
        hits(service, "Fixture description")[0].document.navigation,
        "SUB-7"
    );
    assert_eq!(hits(service, "Retain context")[0].document.navigation, id);
    assert_eq!(hits(service, "release-train")[0].document.navigation, id);
    assert_eq!(
        hits(service, "Aviator checklist")[0].document.navigation,
        "project-1"
    );
    assert_eq!(
        hits(service, "GitHub sign-in")[0].document.navigation,
        "SUB-8"
    );
    let milestone = hits(service, "Altimeter validation");
    assert_eq!(milestone[0].document.kind, "milestone");
    assert_eq!(
        milestone[0].document.parent_id.as_deref(),
        Some("project-1")
    );
}

#[test]
fn api_results_feed_global_search_and_details_restore_with_account_and_policy_fences() {
    let (temp, service, mock, client) = fixture(reply);
    let id = "00000000-0000-0000-0000-000000000001";
    assert_eq!(
        client.issue("SUB-7").unwrap().fields.title,
        "A fixture issue"
    );
    assert_eq!(client.decision(id).unwrap().decision, "Add read calls");
    assert_eq!(
        client.planning_project("project-1").unwrap().name,
        "Cabin instruments"
    );
    assert_eq!(client.project_milestones("project-1").unwrap().len(), 1);

    let mut issue_filters = IssueQuery::new("SUB");
    issue_filters.search = Some("live issue filter".into());
    assert_eq!(client.issues(&issue_filters).unwrap().items.len(), 1);
    let query = DecisionQuery {
        q: Some("live decision filter".into()),
        ..DecisionQuery::default()
    };
    assert_eq!(
        client
            .decisions(&query, &PageRequest::default())
            .unwrap()
            .items
            .len(),
        1
    );
    assert_toolbar_queries(&mock);

    assert_indexed(&service, id);
    assert_oversized_text_is_retained(&client, &service);

    let retained = client.cached_issue("SUB-7").unwrap();
    assert_eq!(
        retained.current().unwrap().description.as_deref(),
        Some("Fixture description")
    );
    assert_eq!(
        client.cached_decision(id).unwrap().current().unwrap().why,
        "Retain context"
    );
    service.set_policy("issues", Policy::default()).unwrap();
    assert!(retained.current().is_none());
    assert!(hits(&service, "Fixture description").is_empty());

    assert_eq!(client.issues(&issue_filters).unwrap().items.len(), 1);
    assert!(hits(&service, "fixture issue").is_empty());

    test_lease::set(test_lease::get().map(|generation| generation.wrapping_add(1)));
    assert!(hits(&service, "Altimeter validation").is_empty());
    assert!(client.cached_project("project-1").is_none());
    drop(temp);

    assert_scoped_cache_is_disabled_until_access_changes();
}

fn assert_scoped_cache_is_disabled_until_access_changes() {
    let (_temp, _, mock, client) = fixture(|request| {
        if request.path == "/api/v1/me" {
            return (
                200,
                json!({
                    "userId":"fixture","displayName":"Fixture","kind":"human",
                    "initiativeAccessMode":"scoped","accessStatus":"available"
                })
                .to_string(),
            );
        }
        reply(request)
    });
    for source in [Source::Issues, Source::Decisions, Source::Projects] {
        assert!(Cache::for_client(&client, source).is_none());
    }
    let reads = || {
        mock.requests()
            .iter()
            .filter(|request| request.path == "/api/v1/me")
            .count()
    };
    assert_eq!(reads(), 1);
    project_access_changed();
    assert!(Cache::for_client(&client, Source::Issues).is_none());
    assert_eq!(reads(), 2);
}

fn assert_oversized_text_is_retained(client: &Client, service: &Service) {
    client.issue("SUB-9").unwrap();
    assert!(client.cached_issue("SUB-9").is_none());
    let mut query = IssueQuery::new("SUB");
    query.search = Some("oversized".into());
    client.issues(&query).unwrap();
    assert_eq!(
        hits(service, "retained long note")[0].document.navigation,
        "SUB-9"
    );
}

#[test]
fn an_issue_that_is_only_mentioned_is_found_and_one_that_is_gone_is_not() {
    use crate::tests::reference_cards::{cards, issue_card};
    let (_temp, service, _mock, client) = fixture(|request| match request.path.as_str() {
        "/api/v1/resolve" => cards(request, |key| match key {
            "SUB-9" => json!({"kind":"issue","status":"missing","issue":null}),
            key => issue_card(key),
        }),
        _ => reply(request),
    });
    for known in ["SUB-7", "SUB-9"] {
        client.issue(known).unwrap();
    }
    client.issue_cards(&["SUB-7", "SUB-9", "SUB-30"]).unwrap();
    let about = hits(&service, "About");
    assert_eq!(about.len(), 1, "no card replaces a record");
    assert_eq!(about[0].document.navigation, "SUB-30");
    assert!(client.cached_issue("SUB-7").is_some());
    assert!(client.cached_issue("SUB-9").is_none());
    assert!(hits(&service, "retained long note").is_empty());
}
