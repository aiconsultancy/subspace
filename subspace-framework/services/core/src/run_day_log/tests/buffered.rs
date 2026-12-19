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
