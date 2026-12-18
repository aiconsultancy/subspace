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
