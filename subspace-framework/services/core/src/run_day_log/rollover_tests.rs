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
