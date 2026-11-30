use std::io::Cursor;

use super::limits::{DownloadLimit, read_bytes};

#[test]
fn archive_limit_validates_mib_and_bounds_declared_and_streamed_bytes() {
    assert!(DownloadLimit::new(0).is_err());
    assert!(DownloadLimit::new(1025).is_err());
    let limit = DownloadLimit::new(1).unwrap();
    assert_eq!(
        read_bytes(Cursor::new(vec![7; 1_048_576]), None, limit, true)
            .unwrap()
            .len(),
        1_048_576
    );
    for declared in [None, Some(1_048_577), Some(2_097_152)] {
        let error = read_bytes(Cursor::new(vec![7; 1_048_577]), declared, limit, true).unwrap_err();
        let message = error.to_string();
        assert!(message.contains("MiB"), "{message}");
        assert!(message.contains("1 MiB"), "{message}");
        assert!(message.contains("github.packageDownloadLimitMiB"));
        assert!(message.contains("folder path"));
    }
    assert!(DownloadLimit::new(1024).is_ok());
}

#[test]
fn default_archive_limit_accepts_packages_above_the_old_limit() {
    let limit = DownloadLimit::default();
    assert!(limit.check(65 * 1_048_576, false).is_ok());
    let message = limit.check(301 * 1_048_576, false).unwrap_err().to_string();
    assert!(message.contains("301.00 MiB"));
    assert!(message.contains("300 MiB"));
    assert!(!message.contains("folder path"));
}
