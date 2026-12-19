use std::fs;

use super::Fixture;

#[test]
fn persistent_handles_write_multiple_lines_and_rotate_across_days_with_pruning() {
    let fixture = Fixture::new(512, 2);
    let mut writer = fixture.open();

    for index in 1..=5 {
        let line = format!("{{\"seq\":{index}}}\n");
        writer.append(line.as_bytes()).unwrap();
    }
    assert!(writer.handles.is_some());
    assert_eq!(
        fs::read_to_string(&fixture.live).unwrap().lines().count(),
        5
    );
    assert_eq!(
        fs::read(&fixture.live).unwrap(),
        fs::read(fixture.dated("2026-01-01")).unwrap()
    );

    fixture.day("2026-01-02");
    writer.append(b"{\"day\":2}\n").unwrap();
    assert_eq!(fixture.dates(), ["2026-01-01", "2026-01-02"]);
    assert_eq!(fs::read(&fixture.live).unwrap(), b"{\"day\":2}\n");

    fixture.day("2026-01-03");
    writer.append(b"{\"day\":3}\n").unwrap();
    assert_eq!(fixture.dates(), ["2026-01-02", "2026-01-03"]);
    assert!(!fixture.dated("2026-01-01").exists());
    assert_eq!(fs::read(&fixture.live).unwrap(), b"{\"day\":3}\n");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = fs::metadata(fixture.dated("2026-01-03"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
}

#[cfg(unix)]
#[test]
fn renamed_or_replaced_dated_log_is_reopened_at_current_path() {
    let fixture = Fixture::new(100, 5);
    let mut writer = fixture.open();
    writer.append(b"{\"n\":1}\n").unwrap();

    let dated = fixture.dated("2026-01-01");
    let renamed = fixture.live.with_file_name("app.log.2026-01-01.moved");
    fs::rename(&dated, &renamed).unwrap();
    // Place a distinct regular file of the same byte length at the dated path
    // so only path-identity validation catches the swap.
    fs::write(&dated, b"{\"n\":0}\n").unwrap();

    writer.append(b"{\"n\":2}\n").unwrap();
    assert_eq!(fs::read(&renamed).unwrap(), b"{\"n\":1}\n");
    assert_eq!(fs::read(&dated).unwrap(), b"{\"n\":0}\n{\"n\":2}\n");
}

#[cfg(unix)]
#[test]
fn replaced_lockfile_reopens_and_returning_writer_prunes_recreated_date() {
    use std::os::unix::fs::MetadataExt as _;

    let fixture = Fixture::new(100, 1);
    let mut writer_a = fixture.open();
    writer_a.append(b"{\"w\":\"a1\"}\n").unwrap();

    // Replace the lockfile between appends; writer_a must switch to the new inode.
    let lock_path = fixture.live.with_file_name("app.log.run-day-v1.lock");
    let moved_lock = fixture.live.with_file_name("app.log.run-day-v1.lock.old");
    fs::rename(&lock_path, &moved_lock).unwrap();
    fs::write(&lock_path, b"").unwrap();
    let new_lock_ino = fs::metadata(&lock_path).unwrap().ino();
    writer_a.append(b"{\"w\":\"a2\"}\n").unwrap();
    assert_eq!(writer_a.lock_file.metadata().unwrap().ino(), new_lock_ino);

    // A second writer advances the day and prunes 2026-01-01 under max_dates=1.
    // When clock moves back and writer_a recreates 2026-01-01, it must prune 2026-01-02.
    fixture.day("2026-01-02");
    let mut writer_b = fixture.open();
    writer_b.append(b"{\"w\":\"b1\"}\n").unwrap();
    assert_eq!(fixture.dates(), ["2026-01-02"]);

    fixture.day("2026-01-01");
    writer_a.append(b"{\"w\":\"a3\"}\n").unwrap();
    assert_eq!(fixture.dates(), ["2026-01-01"]);
}

#[cfg(unix)]
#[test]
fn cached_handles_restore_owner_only_permissions_after_chmod() {
    use std::os::unix::fs::PermissionsExt as _;

    let fixture = Fixture::new(256, 2);
    let mut writer = fixture.open();
    writer.append(b"{\"n\":1}\n").unwrap();

    let dated = fixture.dated("2026-01-01");
    let lock_path = fixture.live.with_file_name("app.log.run-day-v1.lock");
    fs::set_permissions(&dated, fs::Permissions::from_mode(0o644)).unwrap();
    fs::set_permissions(&fixture.live, fs::Permissions::from_mode(0o644)).unwrap();
    fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o644)).unwrap();

    // Widening lockfile permissions must never cause hold_verified to retry-loop,
    // and cached data handles must restore 0o600 on the next append.
    writer.append(b"{\"n\":2}\n").unwrap();
    assert_eq!(
        fs::metadata(&dated).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        fs::metadata(&fixture.live).unwrap().permissions().mode() & 0o777,
        0o600
    );
}
