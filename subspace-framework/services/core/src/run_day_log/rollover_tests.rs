use std::fs;
use std::sync::Arc;

use chrono::NaiveDate;

use super::{Limits, RunDayLog, clear};

#[test]
fn stale_writer_checks_generation_before_deciding_rollover_after_clear() {
    let dir = tempfile::tempdir().unwrap();
    let live = dir.path().join("app.log");
    let day = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
    let open = || RunDayLog::open_with_clock(&live, Limits::new(24, 5), Arc::new(move || day));
    let mut writer_a = open().unwrap();
    let mut writer_b = open().unwrap();
    writer_a.append(b"{\"writer\":\"a12345\"}\n").unwrap();
    clear(&live).unwrap();
    writer_b.append(b"{\"b\":1}\n").unwrap();
    writer_a.append(b"{\"a\":2}\n").unwrap();
    assert_eq!(
        fs::read(&live).unwrap(),
        b"{\"b\":1}\n{\"a\":2}\n",
        "stale cached handle size must not truncate writer B's fresh chunk"
    );
    assert_eq!(
        fs::read(dir.path().join("app.log.2026-01-01")).unwrap(),
        b"{\"b\":1}\n{\"a\":2}\n"
    );
}

#[cfg(unix)]
#[test]
fn unlinked_dated_file_reopens_visible_path_instead_of_writing_orphan_inode() {
    let dir = tempfile::tempdir().unwrap();
    let live = dir.path().join("app.log");
    let dated = dir.path().join("app.log.2026-01-01");
    let day = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
    let mut writer =
        RunDayLog::open_with_clock(&live, Limits::new(100, 5), Arc::new(move || day)).unwrap();
    writer.append(b"{\"first\":1}\n").unwrap();
    fs::remove_file(&dated).unwrap();
    writer.append(b"{\"second\":2}\n").unwrap();
    assert_eq!(fs::read(&dated).unwrap(), b"{\"second\":2}\n");
    assert_eq!(fs::read(&live).unwrap(), b"{\"second\":2}\n");
}
