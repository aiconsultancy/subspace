use serde_json::{Value, json};
use subspace_framework::client_test_support::Mock;

use super::{Client, Initiative, SettingsError};

#[test]
fn assignment_and_catalogue_writes_use_the_record_version() {
    let mock = Mock::new(
        |request| match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/api/v1/initiatives") => {
                assert_eq!(
                    serde_json::from_str::<Value>(&request.body).unwrap(),
                    json!({"name":"Example","ownerId":"owner","channelConfiguration":{"memberUserIds":["owner"]}})
                );
                (
                    201,
                    r#"{"id":"example","name":"Example","version":1,"archived":false}"#.into(),
                )
            }
            ("PUT", "/api/v1/initiatives/example/fleets") => {
                assert_eq!(
                    serde_json::from_str::<Value>(&request.body).unwrap(),
                    json!({"version":1,"fleetIds":["borealis","aurora"]})
                );
                (200, r#"{"id":"example","name":"Example","version":2,"archived":false,"fleetIds":["borealis","aurora"]}"#.into())
            }
            ("PUT", "/api/v1/initiatives/example/repositories") => {
                assert_eq!(
                    serde_json::from_str::<Value>(&request.body).unwrap(),
                    json!({"version":2,"repository":"acme/web","fleetCheckoutEnabled":false})
                );
                (200, r#"{"version":3,"items":[{"repository":"acme/web","fleetCheckoutEnabled":false}]}"#.into())
            }
            (
                "DELETE",
                "/api/v1/initiatives/example/repositories?version=3&repository=acme%2Fweb",
            ) => (
                409,
                r#"{"detail":"Remove the repository from its projects first."}"#.into(),
            ),
            _ => panic!("Unexpected request {}", request.path),
        },
    );
    let client = Client::loopback(&format!("{}/api", mock.base_url()), None).unwrap();
    let initiative = client.create_initiative("Example", "owner").unwrap();
    let fleets = ["borealis", "aurora"].map(str::to_owned);
    let initiative = client
        .save_initiative_fleets(&initiative.id, &fleets, initiative.version)
        .unwrap();
    assert_eq!(initiative.assigned_fleets(), fleets);
    let repos = client
        .add_initiative_repository(&initiative.id, "acme/web", initiative.version)
        .unwrap();
    assert_eq!(repos.items[0].repository, "acme/web");
    assert!(matches!(
        client.remove_initiative_repository(&initiative.id, "acme/web", repos.version),
        Err(SettingsError::LinkedToProjects)
    ));
}

#[test]
fn a_newer_catalogue_does_not_make_an_older_fleet_draft_safe_to_save() {
    let mock = Mock::new(|request| {
        let body = match request.path.as_str() {
            "/api/v1/initiatives/example" => {
                r#"{"id":"example","name":"Example","version":2,"archived":false}"#
            }
            "/api/v1/initiatives/example/repositories" => r#"{"version":3,"items":[]}"#,
            _ => panic!("Unexpected request {}", request.path),
        };
        (200, body.into())
    });
    let client = Client::loopback(&format!("{}/api", mock.base_url()), None).unwrap();
    assert!(matches!(
        client.initiative_settings("example"),
        Err(SettingsError::Conflict)
    ));
}

#[test]
fn inherited_fleets_are_visible_without_becoming_direct_assignments() {
    let row: Initiative = serde_json::from_value(json!({
        "id":"example", "name":"Example", "version":1, "archived":false,
        "fleetId":"aurora", "fleetIds":[], "effectiveFleetIds":["aurora"]
    }))
    .unwrap();
    assert!(row.assigned_fleets().is_empty());
    assert_eq!(row.effective_fleets(), ["aurora"]);
}
