use subspace_framework::client_test_support::Mock;

use super::client;

#[test]
fn reads_the_current_caller_s_initiatives_and_preserves_channel_text() {
    let mock = Mock::new(|request| {
        assert_eq!(request.method, "GET");
        assert_eq!(request.path, "/api/v1/me/initiatives");
        (
            200,
            r#"{"items":[{"id":"dd42ef64-09f4-4082-9d22-714f108ad0cb","name":"Fixture","channels":" #a,   #B\n"}]}"#.into(),
        )
    });
    let entries = client(&mock).member_initiatives().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].id, "dd42ef64-09f4-4082-9d22-714f108ad0cb");
    assert_eq!(entries[0].name, "Fixture");
    assert_eq!(entries[0].channels, " #a,   #B\n");
}

#[test]
fn reads_each_effective_fleet_once_including_an_inherited_assignment() {
    let mock = Mock::new(|request| match request.path.as_str() {
        "/api/v1/me/initiatives" => (
            200,
            r#"{"items":[
                    {"id":"shared","name":"Shared","channels":"","fleetId":"aurora",
                     "fleetIds":["aurora","borealis"],"effectiveFleetIds":["aurora","borealis"],
                     "fleet":{"id":"aurora","name":"Aurora"}},
                    {"id":"child","name":"Child","channels":"","fleetIds":[],
                     "effectiveFleetIds":["aurora","borealis"]},
                    {"id":"empty","name":"Empty","channels":"","effectiveFleetIds":[]},
                    {"id":"legacy","name":"Legacy","channels":"","fleetId":"aurora"}
                ]}"#
            .into(),
        ),
        "/api/v1/fleets/borealis" => (
            200,
            r#"{"id":"borealis","name":"Borealis","fleetApiUrl":"https://fleet.example.com"}"#
                .into(),
        ),
        _ => (404, "{}".into()),
    });
    let entries = client(&mock).member_initiatives().unwrap();
    let requests: Vec<_> = mock
        .requests()
        .into_iter()
        .map(|request| request.path)
        .collect();
    assert_eq!(
        requests,
        ["/api/v1/me/initiatives", "/api/v1/fleets/borealis"]
    );
    for entry in &entries[..2] {
        let fleets: Vec<_> = entry.assigned_fleets().collect();
        assert_eq!(
            (fleets[0].id.as_str(), fleets[1].id.as_str()),
            ("aurora", "borealis")
        );
        assert_eq!(
            fleets[1].fleet_api_url.as_deref(),
            Some("https://fleet.example.com")
        );
    }
    assert_eq!(entries[0].fleet.as_ref().unwrap().id, "aurora");
    assert!(entries[1].fleet.is_none());
    assert_eq!(entries[2].assigned_fleets().count(), 0);
    assert_eq!(entries[3].assigned_fleets().next().unwrap().id, "aurora");
}
