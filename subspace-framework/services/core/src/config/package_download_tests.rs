use std::path::Path;

use serde_json::json;

use super::parse;
use crate::settings::SettingsFile;

#[test]
fn archive_limit_rejects_invalid_config_values_without_echoing_them() {
    for value in [
        json!(0),
        json!(1025),
        json!(-1),
        json!(1.5),
        json!("test-only-not-a-number"),
        json!(null),
    ] {
        let text = json!({"github": {"packageDownloadLimitMiB": value}}).to_string();
        let (_, notices) = parse(&text, Path::new("test-config.json"));
        assert!(
            notices
                .iter()
                .any(|notice| notice.key == "github.packageDownloadLimitMiB"),
            "invalid download limit was silently accepted"
        );
        assert!(!format!("{notices:?}").contains("test-only-not-a-number"));
    }
}

#[test]
fn archive_limit_defaults_and_inclusive_bounds_are_parsed() {
    let (config, notices) = parse("{}", Path::new("test-config.json"));
    assert!(notices.is_empty());
    assert_eq!(config.github.package_download_limit_mib, 300);
    for limit in [1, 300, 1024] {
        let text = json!({"github": {"packageDownloadLimitMiB": limit}}).to_string();
        let (config, notices) = parse(&text, Path::new("test-config.json"));
        assert!(notices.is_empty());
        assert_eq!(config.github.package_download_limit_mib, limit);
    }
    let (config, notices) = parse(
        r#"{"github":{"packageDownloadLimitMiB":1025}}"#,
        Path::new("test-config.json"),
    );
    assert_eq!(notices.len(), 1);
    assert_eq!(config.github.package_download_limit_mib, 300);
}

#[test]
fn ordinary_settings_save_preserves_config_only_archive_limit() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("test-config.json");
    std::fs::write(
        &path,
        r#"{"github":{"packageDownloadLimitMiB":512},"unknown":{"keep":true}}"#,
    )
    .unwrap();
    let mut file = SettingsFile::open(&path).unwrap();
    let mut values = file.values().clone();
    values.repos = vec!["test-org/test-repo".into()];
    file.save(&values).unwrap();
    let saved = std::fs::read_to_string(&path).unwrap();
    let value: serde_json::Value = serde_json::from_str(&saved).unwrap();
    assert_eq!(value["github"]["packageDownloadLimitMiB"], 512);
    assert_eq!(value["unknown"]["keep"], true);
    assert_eq!(
        parse(&saved, &path).0.github.package_download_limit_mib,
        512
    );
}
