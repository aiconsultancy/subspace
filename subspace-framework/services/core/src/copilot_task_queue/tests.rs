use std::fs;

mod settlement;

use super::{
    CombineError, MAX_PROMPT_UTF16, MAX_QUEUED, NewPrompt, QueuedPrompt, TaskQueue, combine,
};

fn queue() -> (tempfile::TempDir, TaskQueue) {
    let dir = tempfile::tempdir().expect("temporary directory");
    let queue = TaskQueue::new(dir.path().join("state").join("copilot-task-queue.json"));
    (dir, queue)
}

fn new_prompt(repo: &str, subject: Option<&str>, prompt: &str) -> NewPrompt {
    NewPrompt {
        repo: repo.into(),
        source: "Test-only source".into(),
        subject: subject.map(str::to_owned),
        title: "Test-only finding".into(),
        prompt: prompt.into(),
    }
}

fn item(repo: &str, title: &str, prompt: &str) -> QueuedPrompt {
    QueuedPrompt {
        id: format!("id-{title}"),
        repo: repo.into(),
        source: "Test-only source".into(),
        subject: None,
        title: title.into(),
        prompt: prompt.into(),
        queued_at: "2026-01-01T00:00:00Z".into(),
    }
}

#[test]
fn queued_prompts_persist_in_order_for_another_handle() {
    let (_dir, queue) = queue();
    let first = queue
        .add(new_prompt("example/one", Some("test-kind:1"), "# First"))
        .expect("add");
    queue
        .add(new_prompt("example/two", None, "# Second"))
        .expect("add");
    let reopened = TaskQueue::new(queue.file.clone());
    let items = reopened.items().expect("items");
    assert_eq!(items.len(), 2);
    assert_eq!(items[0], first);
    assert_eq!(items[1].repo, "example/two");
    assert!(chrono::DateTime::parse_from_rfc3339(&items[0].queued_at).is_ok());
    assert_ne!(items[0].id, items[1].id);
}

#[cfg(unix)]
#[test]
fn the_queue_file_is_owner_only() {
    use std::os::unix::fs::PermissionsExt as _;
    let (_dir, queue) = queue();
    queue
        .add(new_prompt("example/one", None, "# Prompt"))
        .expect("add");
    let mode = fs::metadata(&queue.file)
        .expect("metadata")
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
    let dir_mode = fs::metadata(queue.file.parent().expect("dir"))
        .expect("metadata")
        .permissions()
        .mode();
    assert_eq!(dir_mode & 0o777, 0o700);
}

#[test]
fn a_subject_is_queued_once_per_repository() {
    let (_dir, queue) = queue();
    queue
        .add(new_prompt("example/one", Some("test-kind:1"), "# Old"))
        .expect("add");
    queue
        .add(new_prompt("Example/One", Some("test-kind:1"), "# New"))
        .expect("add");
    queue
        .add(new_prompt(
            "example/two",
            Some("test-kind:1"),
            "# Elsewhere",
        ))
        .expect("add");
    let items = queue.items().expect("items");
    let prompts: Vec<&str> = items.iter().map(|item| item.prompt.as_str()).collect();
    assert_eq!(prompts, ["# New", "# Elsewhere"]);
}

#[test]
fn invalid_prompts_are_refused_and_a_full_queue_says_so() {
    let (_dir, queue) = queue();
    for bad in [
        new_prompt("not-a-repo", None, "# Prompt"),
        new_prompt("example/one", None, "   "),
        new_prompt("example/one", None, &"x".repeat(MAX_PROMPT_UTF16 + 1)),
        new_prompt("example/one", Some("no-colon"), "# Prompt"),
    ] {
        let error = queue.add(bad).expect_err("refused");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
    }
    for _ in 0..MAX_QUEUED {
        queue
            .add(new_prompt("example/one", None, "# Prompt"))
            .expect("add");
    }
    let error = queue
        .add(new_prompt("example/one", None, "# Prompt"))
        .expect_err("full");
    assert!(error.to_string().contains("Send or remove"));
}

#[test]
fn remove_takes_only_the_named_items() {
    let (_dir, queue) = queue();
    let one = queue
        .add(new_prompt("example/one", None, "# One"))
        .expect("add");
    let two = queue
        .add(new_prompt("example/one", None, "# Two"))
        .expect("add");
    assert_eq!(
        queue
            .remove(&[one.id.clone(), "unknown".into()])
            .expect("remove"),
        1
    );
    assert_eq!(queue.items().expect("items"), [two]);
    assert_eq!(queue.remove(&[one.id]).expect("remove"), 0);
}

#[test]
fn claiming_requires_the_entire_exact_selection() {
    let (_dir, queue) = queue();
    let one = queue
        .add(new_prompt("example/one", None, "# One"))
        .expect("add");
    let mut two = queue
        .add(new_prompt("example/one", None, "# Two"))
        .expect("add");
    two.prompt = "# Different".into();

    assert!(queue.claim(&[one.clone(), two]).is_err());
    assert_eq!(queue.items().expect("items").len(), 2);
    assert_eq!(
        queue.remove(std::slice::from_ref(&one.id)).expect("remove"),
        1
    );
    assert!(queue.claim(&[one]).is_err());
}

#[test]
fn a_dropped_claim_cannot_be_replaced_or_removed_by_another_handle() {
    let (_dir, queue) = queue();
    let prompt = new_prompt("example/one", Some("test-kind:1"), "# One");
    let one = queue.add(prompt.clone()).expect("add");
    let expected = std::slice::from_ref(&one);
    drop(queue.claim(expected).expect("claim"));

    let reopened = TaskQueue::new(queue.file.clone());
    assert!(reopened.claim(expected).is_err());
    assert!(reopened.add(prompt).is_err());
    assert_eq!(reopened.remove(&[one.id]).expect("remove"), 0);
}

#[test]
fn an_unknown_file_version_is_not_overwritten() {
    let (_dir, queue) = queue();
    fs::create_dir_all(queue.file.parent().expect("dir")).expect("dir");
    fs::write(&queue.file, r#"{"version":9,"items":[]}"#).expect("write");
    assert!(queue.items().is_err());
    assert!(queue.add(new_prompt("example/one", None, "# P")).is_err());
    assert!(
        fs::read_to_string(&queue.file)
            .expect("read")
            .contains("\"version\":9")
    );
}

#[test]
fn a_combined_prompt_has_a_shared_goal_then_one_section_per_item() {
    let items = [
        item("example/one", "Risk A", "# Fix A\n\n## Goal\n\nFix A.\n"),
        item("example/one", "Risk B", "# Fix B\n\n## Goal\n\nFix B.\n"),
    ];
    let combined = combine(&items, MAX_PROMPT_UTF16).expect("combined");
    let prompt = &combined.prompt;
    assert_eq!(combined.repo, "example/one");
    assert!(prompt.starts_with("# Copilot task: 2 queued items in example/one\n"));
    let goal = prompt
        .find("## Goal\n\nComplete each item")
        .expect("shared goal");
    let done = prompt
        .find("The work is done when")
        .expect("done condition");
    let list = prompt
        .find("## Items\n\n1. Test-only source · Risk A\n2. Test-only source · Risk B")
        .expect("item list");
    let first = prompt
        .find("# Item 1 of 2: Test-only source · Risk A\n\n## Fix A\n\n### Goal\n\nFix A.")
        .expect("first item, its headings one level deeper");
    let second = prompt
        .find("# Item 2 of 2: Test-only source · Risk B")
        .expect("second item");
    assert!(goal < done && done < list && list < first && first < second);
    assert_eq!(combined.chars, prompt.encode_utf16().count());
}

#[test]
fn identical_long_sections_appear_once_and_short_or_fenced_ones_stay() {
    let evidence = format!(
        "## Evidence pack\n\n{}\n",
        "Shared evidence line. ".repeat(20)
    );
    let fenced = "```\n# not a heading\n```\n";
    let a = format!("# Fix A\n\n## Notes\n\n{fenced}\n## Authority\n\n- yes\n\n{evidence}");
    let b = format!("# Fix B\n\n## Notes\n\n{fenced}\n## Authority\n\n- yes\n\n{evidence}");
    let combined = combine(
        &[item("example/one", "A", &a), item("example/one", "B", &b)],
        MAX_PROMPT_UTF16,
    )
    .expect("combined");
    let prompt = &combined.prompt;
    assert_eq!(combined.shared, 1);
    assert_eq!(prompt.matches("Shared evidence line.").count(), 20);
    assert!(prompt.contains("### Evidence pack\n\nSame as this section in item 1."));
    assert_eq!(
        prompt.matches("### Authority\n\n- yes").count(),
        2,
        "short sections repeat"
    );
    assert_eq!(
        prompt.matches("# not a heading").count(),
        2,
        "fenced text is not a heading"
    );
    assert!(!prompt.contains("\n## not a heading"));
}

#[test]
fn a_batch_spans_one_repository() {
    let error = combine(
        &[
            item("example/one", "A", "# A"),
            item("Example/ONE", "B", "# B"),
            item("example/two", "C", "# C"),
        ],
        MAX_PROMPT_UTF16,
    )
    .expect_err("mixed");
    assert_eq!(
        error,
        CombineError::MixedRepositories(vec!["example/one".into(), "example/two".into()])
    );
    assert!(error.to_string().contains("example/one, example/two"));
    assert_eq!(combine(&[], MAX_PROMPT_UTF16), Err(CombineError::Empty));
}

#[test]
fn a_single_prompt_at_the_queue_limit_is_sendable_verbatim() {
    let (_dir, queue) = queue();
    let text = "🔧".repeat(MAX_PROMPT_UTF16 / 2);
    let items = [queue
        .add(new_prompt("example/one", None, &text))
        .expect("queued")];
    let result = combine(&items, MAX_PROMPT_UTF16).expect("single prompt fits");
    assert_eq!(result.repo, "example/one");
    assert_eq!(result.chars, MAX_PROMPT_UTF16);
    assert_eq!(result.prompt, text);
    assert_eq!(result.shared, 0);
}

#[test]
fn a_combined_prompt_over_the_limit_says_how_long_it_is() {
    let long = "x".repeat(400);
    let items = [
        item("example/one", "A", &format!("# A\n\n{long}")),
        item("example/one", "B", &format!("# B\n\n{long}")),
    ];
    let fits = combine(&items, MAX_PROMPT_UTF16).expect("fits");
    let error = combine(&items, fits.chars - 1).expect_err("too long");
    assert_eq!(
        error,
        CombineError::TooLong {
            chars: fits.chars,
            limit: fits.chars - 1
        }
    );
    assert!(error.to_string().contains("Select fewer items"));
}
