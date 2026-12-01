//! A fictional app makes Copilot its default chat engine. The setting is
//! process-wide, so this is the only test in the binary.

use std::{fs, path::Path};

use subspace_core::config::{self, ChatEngine, configure_default_chat_engine};

fn engine_of(json: &str) -> ChatEngine {
    config::parse(json, Path::new("/c/config.json"))
        .0
        .chat
        .engine
}

#[test]
fn product_default_applies_only_when_the_file_names_no_engine() {
    assert!(configure_default_chat_engine(ChatEngine::Copilot));
    assert!(!configure_default_chat_engine(ChatEngine::Pi));

    assert_eq!(engine_of("{}"), ChatEngine::Copilot);
    assert_eq!(engine_of(r#"{"chat":{}}"#), ChatEngine::Copilot);
    assert_eq!(engine_of(r#"{"chat":{"engine":"off"}}"#), ChatEngine::Off);
    assert_eq!(engine_of(r#"{"chat":{"engine":"pi"}}"#), ChatEngine::Pi);
    assert_eq!(engine_of("{ nope"), ChatEngine::Copilot);

    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("missing.json");
    let (config, notices) = config::load(&missing);
    assert_eq!(config.chat.engine, ChatEngine::Copilot);
    assert!(notices.is_empty());

    let unreadable = dir.path().join("unreadable.json");
    fs::create_dir(&unreadable).unwrap();
    let (config, notices) = config::load(&unreadable);
    assert_eq!(config.chat.engine, ChatEngine::Copilot);
    assert_eq!(notices.len(), 1);

    let mut settings = subspace_core::settings::SettingsFile::open(&missing).unwrap();
    assert_eq!(settings.values().chat_engine, ChatEngine::Copilot);
    settings.save(&settings.values().clone()).unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&missing).unwrap()).unwrap();
    assert!(saved["chat"].get("engine").is_none());

    let mut explicit = settings.values().clone();
    explicit.chat_engine = ChatEngine::Pi;
    settings.save(&explicit).unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&fs::read(&missing).unwrap()).unwrap();
    assert_eq!(saved["chat"]["engine"], "pi");
}
