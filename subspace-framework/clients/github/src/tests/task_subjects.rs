//! App subject dispatch and wire compatibility, with no live service access.

use serde_json::{Value, json};
use subspace_client_test_support::Mock;
use subspace_core::copilot_agent_tasks::{Submission, SubmissionTimeout, register_subject_kind};

use super::{client, token};
use crate::copilot_agents::{StartTask, Subject, Task, TaskScope};

fn input(kind: &str) -> StartTask<String> {
    StartTask {
        repo: "example-org/example-app".into(),
        prompt: "Fix the example finding".into(),
        model: None,
        base_ref: Some("main".into()),
        create_pull_request: true,
        subject: Some(Subject {
            kind: kind.into(),
            id: "issue-7".into(),
        }),
    }
}

fn signed_in(url: &str) -> crate::Client {
    let credentials = std::sync::Arc::new(
        subspace_core::credentials::Credentials::new(
            &subspace_core::config::Config::default(),
            super::Env(token("fixture")),
            super::NoCli,
        )
        .with_signed_in(subspace_core::credentials::SignedInAccounts::memory()),
    );
    credentials
        .sign_in("example-user", &subspace_core::Secret::new("fixture"))
        .unwrap();
    crate::Client::new(credentials)
        .with_api_url(url)
        .with_work_account(Some("example-user".into()))
}

#[test]
fn app_subject_dispatch_preserves_the_kind_and_shared_dispatch_state() {
    register_subject_kind("example-finding").unwrap();
    let mock = Mock::new(|request| match request.path.as_str() {
        "/graphql" => (
            200,
            json!({"data":{"viewer":{"login":"example-user","id":"U_example"}}}).to_string(),
        ),
        "/agents/repos/example-org/example-app/tasks" => {
            let body: Value = serde_json::from_str(&request.body).unwrap();
            assert_eq!(body["prompt"], "Fix the example finding");
            assert_eq!(body["base_ref"], "main");
            assert!(body.get("subject").is_none());
            (
                201,
                json!({"id":"task-7","state":"queued","created_at":"2026-10-03T00:00:00Z"})
                    .to_string(),
            )
        }
        _ => (404, "{}".into()),
    });
    let client = signed_in(mock.base_url());
    let submission = Submission::default();
    let input = input("example-finding");
    let scope = TaskScope {
        configured_repos: vec![input.repo.clone()],
    };
    let task = client
        .start_copilot_agent_task_for_subject(&input, &scope, &submission)
        .unwrap();
    let saved = serde_json::to_value(&task).unwrap();
    assert_eq!(saved["subject"]["kind"], "example-finding");
    let loaded: Task<String> = serde_json::from_value(saved).unwrap();
    assert_eq!(loaded, task);
    assert_eq!(loaded.id, "task-7");
    assert!(submission.clone().was_dispatched());
    assert_eq!(submission.expire(), SubmissionTimeout::Unknown);
    assert!(submission.was_dispatched());
}

#[test]
fn unregistered_subjects_never_reach_dispatch() {
    let client = client("http://127.0.0.1:9".into(), &token("fixture"));
    let submission = Submission::default();
    let input = input("unregistered-finding");
    let scope = TaskScope {
        configured_repos: vec![input.repo.clone()],
    };
    let error = client
        .start_copilot_agent_task_for_subject(&input, &scope, &submission)
        .unwrap_err();
    assert!(error.to_string().contains("not registered"));
    assert!(!submission.was_dispatched());
}
