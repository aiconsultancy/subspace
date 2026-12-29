use std::sync::mpsc;
use std::time::Duration;

use super::{drain_for_test, run};

#[test]
fn drain_waits_for_both_earlier_workers() {
    let (started, starts) = mpsc::channel();
    let mut releases = Vec::new();
    for _ in 0..2 {
        let (release, wait) = mpsc::channel();
        releases.push(release);
        let started = started.clone();
        run(move || {
            started.send(()).unwrap();
            wait.recv_timeout(Duration::from_secs(20)).unwrap();
        });
    }
    for _ in 0..2 {
        starts.recv_timeout(Duration::from_secs(20)).unwrap();
    }
    let (done, result) = mpsc::channel();
    std::thread::spawn(move || done.send(drain_for_test()).unwrap());
    releases[0].send(()).unwrap();
    assert!(result.recv_timeout(Duration::from_millis(100)).is_err());
    releases[1].send(()).unwrap();
    assert!(
        result
            .recv_timeout(Duration::from_secs(20))
            .unwrap()
            .is_ok()
    );
}
