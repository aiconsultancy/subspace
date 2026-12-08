use std::time::{Duration, Instant};

use serde_json::json;
use subspace_api_client::hub::Hub;
use subspace_api_client::{Client, ListQuery, ListTab};
use subspace_framework::client_test_support::{Mock, Request};

use super::{access, failure, view};
use crate::listing::Failure;
use crate::scope::Access;
use crate::test_support::row;
use subspace_api_client::{
    hub::{HubSnapshot, HubStatus, ReadError},
    model::Me,
};

/// The fixture API's routes, as the hub reads them for one list.
fn fixture(request: &Request) -> (u16, String) {
    let path = request.path.split('?').next().unwrap_or_default();
    match path {
        "/api/v1/me" => (
            200,
            json!({"userId":"me","kind":"human","displayName":"Ada Fixture"}).to_string(),
        ),
        "/api/v1/projects" => (
            200,
            json!({"items":[{"id":"project-1","key":"SUB","name":"Fixture project","defaultStateId":"state-1","archivedAt":null}],"nextCursor":null}).to_string(),
        ),
        "/api/v1/projects/SUB/workflow-states" => (
            200,
            json!({"items":[{"id":"state-1","projectId":"project-1","name":"Started","type":"started","position":1,"isDefault":true}],"nextCursor":null}).to_string(),
        ),
        "/api/v1/issues/groups" => (
            200,
            json!({"groupBy":"state","groups":[{"stateId":"state-1","stateType":"started","count":1,"items":[row("1","Fixture issue")],"nextCursor":null}]}).to_string(),
        ),
        _ => (404, "{}".into()),
    }
}

/// The snapshot once it carries the list the query read.
fn listed(hub: &Hub) -> HubSnapshot {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let snapshot = hub.snapshot();
        if snapshot.list().is_some() {
            return snapshot;
        }
        assert!(
            Instant::now() < deadline,
            "the hub did not read the list: {:?}",
            snapshot.status()
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn a_view_keeps_the_list_and_its_identity_from_one_snapshot() {
    let mock = Mock::new(fixture);
    let client = Client::loopback(&format!("{}/api", mock.base_url()), None)
        .unwrap()
        .without_live();
    let hub = Hub::from_client(client, "Subspace API");
    hub.activate(ListQuery::new(ListTab::Active).project(Some("SUB")))
        .unwrap();
    let snapshot = listed(&hub);
    assert_eq!(snapshot.list_project(), Some("SUB"));
    assert!(snapshot.list_id().is_some());
    let parts = view(&snapshot).into_parts();

    assert_eq!(parts.profile_name, snapshot.profile_name());
    assert_eq!(
        parts.list.list.map(|list| list.installation),
        snapshot.list_id()
    );
    assert_eq!(parts.list.list_project(), snapshot.list_project());
    assert_eq!(parts.list.request_revision, snapshot.list_revision());
    assert_eq!(parts.list.read_at, snapshot.updated_at());
    let groups = parts.list.groups.as_ref().unwrap();
    assert_eq!(groups.len(), snapshot.list().unwrap().groups.len());
    assert_eq!(groups[0].key, "state-1");
    assert_eq!(groups[0].rows.len(), 1);
}

#[test]
fn connection_uses_me_and_edge_failures_remove_access() {
    let me: Me = serde_json::from_value(
        serde_json::json!({"userId":"fixture-me","kind":"human","displayName":"Ada Fixture"}),
    )
    .unwrap();
    assert_eq!(
        access(&HubStatus::Ready, Some(&me)),
        Access::Ready {
            display_name: "Ada Fixture".into()
        }
    );
    assert_eq!(
        access(&HubStatus::Error(ReadError::SignInNeeded), Some(&me)),
        Access::Failed(Failure::Edge)
    );
    assert_eq!(failure(&ReadError::Network), Failure::Network);
    assert_eq!(failure(&ReadError::Forbidden), Failure::Forbidden);
}
