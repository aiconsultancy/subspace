use super::{Settings, Url, operator_url};

#[test]
fn fleet_routes_keep_separate_networks_and_the_shared_api() {
    let source = r#"{
      "control_url": "https://shared.example.com",
      "api_address": "10.20.0.4",
      "irc_host": "irc.example.com",
      "irc_port": 6697,
      "irc_address": "10.20.0.4",
      "operator_https": {"https://fleet-a.example.com": "10.20.0.5"},
      "additional_networks": [{
        "control_url": "https://other.example.com",
        "irc": {"ircs://irc-b.example.com": "10.20.0.4"},
        "operator_https": {"https://fleet-b.example.com": "10.20.0.5"}
      }]
    }"#;
    let directory = tempfile::tempdir().unwrap();
    let api = Url::parse("https://api.example.com").unwrap();
    let settings: Settings = serde_json::from_str(source).unwrap();
    let (primary, additional, destinations) = settings.prepare(directory.path(), &api).unwrap();
    assert_eq!(
        primary.targets["api.example.com:443"].to_string(),
        "10.20.0.4:443"
    );
    assert_eq!(
        additional[0].targets["irc-b.example.com:6697"].to_string(),
        "10.20.0.4:6697"
    );
    assert_eq!(
        primary.targets["fleet-a.example.com:443"],
        additional[0].targets["fleet-b.example.com:443"]
    );
    assert_ne!(primary.state_dir, additional[0].state_dir);
    assert_eq!(destinations.operator_authorities.len(), 2);

    let duplicate = source.replace("fleet-b.example.com", "fleet-a.example.com");
    let settings: Settings = serde_json::from_str(&duplicate).unwrap();
    assert!(settings.prepare(directory.path(), &api).is_err());
}

#[test]
fn operator_settings_accept_only_https_origins_on_port_443() {
    assert!(operator_url("https://fleet.example.com:443").is_ok());
    for url in [
        "https://fleet.example.com:444",
        "http://fleet.example.com",
        "https://fleet.example.com/api",
        "https://fleet.example.com/?key=example",
        "https://user@fleet.example.com",
        "https://127.0.0.1",
    ] {
        assert!(operator_url(url).is_err(), "{url}");
    }
}
