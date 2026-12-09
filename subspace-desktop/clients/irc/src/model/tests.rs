use super::config::{default_port, default_true};
use super::{NetworkConfig, Sasl};

#[test]
fn defaults_are_tls_and_auto_connect() {
    assert_eq!(default_port(), 6697);
    assert!(default_true());
}

#[test]
fn minimal_network_config_uses_defaults() {
    let config: NetworkConfig =
        serde_json::from_str(r#"{"id":"local","host":"127.0.0.1","nickname":"me"}"#).unwrap();
    assert_eq!(config.port, 6697);
    assert!(config.tls);
    assert!(config.auto_connect);
    assert!(config.highlights.is_empty());
    assert!(config.sasl.is_none());
}

#[test]
fn sasl_debug_redacts_password() {
    let sasl = Sasl {
        username: "ada@mobile".to_owned(),
        password: "super-secret-password".to_owned(),
        password_file: None,
        external: false,
        credential: None,
    };
    let debug = format!("{sasl:?}");
    assert!(debug.contains("ada@mobile"), "{debug}");
    assert!(!debug.contains("super-secret-password"), "{debug}");
    assert!(debug.contains("***"), "{debug}");
}
