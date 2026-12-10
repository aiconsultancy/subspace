use gpui_kit::{AppContext as _, TestAppContext};
use subspace_framework::client_test_support::Mock;

use super::{Catalog, Client, Error, Repositories, Selection, native, ordered};

#[test]
fn initiative_repositories_come_first_and_overlap_only_once() {
    let linked = ["acme/api", "acme/web"].map(str::to_owned);
    let favourites = ["acme/tools", "Acme/Web", "ACME/TOOLS"].map(str::to_owned);
    assert_eq!(
        ordered(&linked, &favourites),
        ["acme/api", "Acme/Web", "acme/tools"]
    );
}

#[test]
fn reads_the_selected_initiatives_repository_catalogue() {
    let mock = Mock::new(|request| {
        assert_eq!(request.method, "GET");
        assert_eq!(request.path, "/api/v1/initiatives/example/repositories");
        (
            200,
            r#"{"version":4,"items":[{"repository":"acme/web","fleetCheckoutEnabled":false}]}"#
                .into(),
        )
    });
    let client = Client::loopback(&format!("{}/api", mock.base_url()), None).unwrap();
    assert_eq!(
        client
            .initiative_repository_catalogue("example")
            .unwrap()
            .items[0]
            .repository,
        "acme/web"
    );
}

#[gpui_kit::test]
fn a_missing_endpoint_disables_scope_and_a_transient_error_keeps_it(cx: &mut TestAppContext) {
    let catalog = cx.new(|_| Catalog::default());
    let repos = cx.new(|cx| Repositories::new(catalog, cx));
    repos.update(cx, |repos, _| {
        assert!(repos.apply(Ok(vec!["acme/web".into()])));
        assert!(!repos.apply(Err(Error::Network)));
        assert!(repos.available);
        assert_eq!(repos.names(), ["acme/web"]);
        assert!(repos.retry_on_activation);
        assert!(repos.apply(Err(Error::NotFound)));
        assert!(!repos.retry_on_activation);
        assert!(!repos.available);
        assert!(repos.names().is_empty());
        assert!(repos.apply(Ok(Vec::new())));
        assert!(
            repos.available,
            "an empty catalogue still supports the picker"
        );
    });
}

#[test]
fn the_selection_survives_a_membership_outage_for_the_same_scope() {
    let initiative = serde_json::from_value(serde_json::json!({
        "id": "example",
        "name": "Example",
        "channels": ""
    }))
    .unwrap();
    let mut catalog = Catalog {
        items: vec![initiative],
        selected: Some("example".into()),
        scope: native::generation(),
        place: Some("fixture-account".into()),
        ..Catalog::default()
    };
    catalog.outcome.record(catalog.scope, &Err(Error::Network));
    assert_eq!(
        Selection::current(&catalog).map(|selection| selection.initiative),
        Some("example".into())
    );
    catalog
        .outcome
        .record(catalog.scope, &Err(Error::Forbidden));
    assert!(Selection::current(&catalog).is_none());
}
