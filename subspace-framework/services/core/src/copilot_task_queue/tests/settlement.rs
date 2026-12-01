use std::fs;

use crate::copilot_agent_tasks::{TaskRef, TaskStore};

use super::super::{File, TaskQueue};
use super::{item, new_prompt, queue};

fn confirmed_task() -> TaskRef {
    TaskRef {
        repo: "example/one".into(),
        task_id: "fixture-task".into(),
        created_at: "2026-01-01T00:00:00Z".into(),
        monitor: true,
    }
}

#[test]
fn a_legacy_queue_can_be_claimed_released_and_completed() {
    let (_dir, queue) = queue();
    let one = item("example/one", "One", "# One");
    let legacy = serde_json::json!({"version": 1, "items": [one.clone()]});
    fs::create_dir_all(queue.file.parent().unwrap()).unwrap();
    fs::write(&queue.file, legacy.to_string()).unwrap();

    let reopened = TaskQueue::new(queue.file.clone());
    let expected = std::slice::from_ref(&one);
    let claim = queue.claim(expected).unwrap();
    assert!(reopened.items().unwrap().is_empty());
    assert!(reopened.claim(expected).is_err());
    claim.release().unwrap();
    assert_eq!(reopened.items().unwrap(), expected);

    let store = TaskStore::new(queue.file.with_file_name("tasks.json"));
    reopened
        .claim(expected)
        .unwrap()
        .confirm(confirmed_task(), Vec::new(), &store)
        .unwrap();
    assert!(File::read(&queue.file).unwrap().items.is_empty());
}

#[test]
fn recovery_preserves_existing_choices_and_never_releases_unknown_claims() {
    let (_dir, queue) = queue();
    let path = queue.file.with_file_name("tasks.json");
    let store = TaskStore::new(path.clone());
    let sent = queue
        .add(new_prompt("example/one", None, "# Sent"))
        .unwrap();
    let unknown = queue
        .add(new_prompt("example/one", None, "# Unknown"))
        .unwrap();
    drop(queue.claim(std::slice::from_ref(&unknown)).unwrap());
    let claim = queue.claim(&[sent]).unwrap();
    fs::write(&path, "temporary invalid state").unwrap();
    let subject = "other:fixture-task";
    assert!(
        claim
            .confirm(confirmed_task(), vec![subject.into()], &store)
            .is_err()
    );

    fs::remove_file(&path).unwrap();
    let mut existing = confirmed_task();
    existing.monitor = false;
    store.record(subject, existing.clone()).unwrap();
    let reopened = TaskQueue::new(queue.file.clone());
    reopened.settle_confirmed(&store).unwrap();
    reopened.settle_confirmed(&store).unwrap();

    assert_eq!(store.tasks(subject).unwrap(), [existing]);
    let file = File::read(&queue.file).unwrap();
    assert!(file.confirmed.is_empty());
    assert_eq!(file.claimed.as_slice(), std::slice::from_ref(&unknown.id));
    assert_eq!(file.items, [unknown]);
}

#[test]
fn claims_wait_for_the_sibling_lock_across_processes() {
    use std::io::{BufRead as _, BufReader};
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Duration;

    const TEST: &str = concat!(
        module_path!(),
        "::claims_wait_for_the_sibling_lock_across_processes"
    );
    const CHILD_QUEUE: &str = "SUBSPACE_QUEUE_LOCK_TEST_CHILD";
    if let Some(path) = std::env::var_os(CHILD_QUEUE) {
        let queue = TaskQueue::new(path.into());
        let expected = queue.items().unwrap();
        println!("queue child ready");
        assert!(queue.claim(&expected).is_ok());
        println!("queue child claimed");
        return;
    }

    let (_dir, queue) = queue();
    let item = queue
        .add(new_prompt("example/one", None, "# Prompt"))
        .unwrap();
    let guard = crate::state::lock_private_json(&queue.file).unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            TEST.trim_start_matches("subspace_core::"),
            "--nocapture",
        ])
        .env(CHILD_QUEUE, &queue.file)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let (messages, receiver) = mpsc::channel();
    let stdout = child.stdout.take().unwrap();
    let reader = std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if line.starts_with("queue child ") && messages.send(line).is_err() {
                return;
            }
        }
    });
    let ready = receiver.recv_timeout(Duration::from_secs(5));
    let while_locked = receiver.recv_timeout(Duration::from_millis(100));
    drop(guard);
    let claimed = receiver.recv_timeout(Duration::from_secs(5));
    let status = child.wait().unwrap();
    reader.join().unwrap();

    assert_eq!(ready.unwrap(), "queue child ready");
    assert_eq!(while_locked, Err(mpsc::RecvTimeoutError::Timeout));
    assert_eq!(claimed.unwrap(), "queue child claimed");
    assert!(status.success());
    assert!(queue.claim(&[item]).is_err());
}
