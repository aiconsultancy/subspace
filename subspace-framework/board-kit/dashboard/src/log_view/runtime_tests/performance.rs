//! Offline production-view frame probe. No logger, credentials or services.

use std::io::{BufRead as _, Write as _};
use std::time::Instant;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{TestAppContext, px, size};
use subspace_core::log::{Level, Record};

use super::LogView;

const RECORDS: usize = 5_000;

fn fixture(mebibytes: usize) -> (tempfile::NamedTempFile, usize) {
    let mut file = tempfile::NamedTempFile::new().unwrap();
    let body = "Synthetic request completed with offline fixture data. ";
    let message = body.repeat(mebibytes * 1024 * 1024 / RECORDS / body.len() + 1);
    for seq in 1..=RECORDS {
        let record = Record {
            seq: seq as u64,
            at: chrono::DateTime::from_timestamp(1_800_000_000, 0).unwrap(),
            level: Level::Info,
            target: "fixture".into(),
            message: message.clone(),
            fields: vec![("operation".into(), "offline request".into())],
        };
        serde_json::to_writer(&mut file, &record).unwrap();
        writeln!(&mut file).unwrap();
    }
    let bytes = file.as_file().metadata().unwrap().len() as usize;
    (file, bytes)
}

#[gpui_kit::test]
#[ignore = "explicit offline performance probe, prints frame timings"]
fn fixture_log_frame_timings(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    let (view, cx) = cx.add_window_view(LogView::new);
    cx.simulate_resize(size(px(1440.), px(800.)));
    for mib in [1, 5, 25] {
        let (file, bytes) = fixture(mib);
        let start = Instant::now();
        let input = std::fs::read(file.path()).unwrap();
        let read = start.elapsed();
        let start = Instant::now();
        let records: Vec<Record> = input
            .lines()
            .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
            .collect();
        let parse = start.elapsed();
        assert_eq!(records.len(), RECORDS);
        view.update(cx, |view, cx| {
            view.poll = None;
            view.follow = false;
            view.records = records;
            view.refresh_matching();
            cx.notify();
        });
        let mut frames = Vec::new();
        for _ in 0..3 {
            view.update(cx, |_, cx| cx.notify());
            let start = Instant::now();
            cx.update(|window, cx| window.render_frame(cx));
            frames.push(start.elapsed().as_secs_f64() * 1_000.);
        }
        eprintln!(
            "LOG_PERF bytes={bytes} records={RECORDS} read_ms={:.3} parse_ms={:.3} frame_ms={frames:?}",
            read.as_secs_f64() * 1_000.,
            parse.as_secs_f64() * 1_000.,
        );
        assert!(frames.iter().all(|time| time.is_finite()));
    }
}
