use std::io::{BufRead as _, BufReader, Read as _, Write as _};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use serde_json::json;
use subspace_client_test_support::Mock;
use subspace_core::Secret;
use subspace_core::config::Config;
use subspace_core::copilot_agent_tasks::{Submission, SubmissionTimeout};
use subspace_core::credentials::{Credentials, Environment, Runner, SignedInAccounts};

use crate::Client;
use crate::copilot_agents::{StartTask, TaskScope};

mod truncated;

struct TestEnv;
impl Environment for TestEnv {
    fn var(&self, name: &str) -> Option<String> {
        (name == "GH_TOKEN").then(|| "test-only-offline-credential".into())
    }
}

struct NoCli;
impl Runner for NoCli {
    fn run(&self, _: &str, _: &[&str], _: &[&str], _: Duration) -> Result<String, String> {
        Err("No CLI in this fixture".into())
    }
}

fn blocked_post(listener: TcpListener, entered: mpsc::Sender<()>, release: mpsc::Receiver<()>) {
    let mut stream = read_post(&listener, "POST /agents/repos/");
    entered.send(()).unwrap();
    release.recv_timeout(Duration::from_secs(10)).unwrap();
    let body = r#"{"id":"test-task-posted","state":"queued"}"#;
    // A correct timed-out client has already closed the connection.
    _ = write!(
        stream,
        "HTTP/1.1 201 Created\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn read_post(listener: &TcpListener, expected: &str) -> TcpStream {
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(Instant::now() < deadline, "POST did not arrive");
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(error) => panic!("accept: {error}"),
        }
    };
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    assert!(line.starts_with(expected));
    let mut length = 0;
    loop {
        line.clear();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0);
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().unwrap();
        }
    }
    reader.read_exact(&mut vec![0; length]).unwrap();
    stream
}

fn fixture_listener() -> (TcpListener, String) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    (listener, url)
}

fn write_response(stream: &mut TcpStream, code: u16, body: &str, declared_length: usize) {
    stream
        .set_write_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    write!(
        stream,
        "HTTP/1.1 {code} Fixture\r\nContent-Length: {declared_length}\r\nConnection: close\r\n\r\n{body}"
    )
    .unwrap();
}

fn post_responses(responses: Vec<(u16, &'static str)>) -> (String, std::thread::JoinHandle<()>) {
    let (listener, url) = fixture_listener();
    let server = std::thread::spawn(move || {
        for (code, body) in responses {
            let mut stream = read_post(&listener, "POST /agents/repos/");
            write_response(&mut stream, code, body, body.len());
        }
        std::thread::sleep(Duration::from_millis(100));
        assert!(
            listener.accept().is_err(),
            "an ambiguous or definitive POST must not be retried"
        );
    });
    (url, server)
}

fn submit_fixture(
    url: String,
    submission: &Submission,
) -> Result<serde_json::Value, subspace_core::http::Error> {
    let credentials = Credentials::new(&Config::default(), TestEnv, NoCli);
    let client = Client::new(Arc::new(credentials)).with_api_url(url);
    super::post(
        &client,
        "test-user",
        "/agents/repos/example/one/tasks",
        json!({"prompt":"fixture"}),
        submission,
    )
}

#[test]
fn raw_client_rejections_keep_their_status_despite_display_error_remapping() {
    for code in [422, 413, 415, 429] {
        let (url, server) = post_responses(vec![(code, r#"{"message":"Rejected"}"#)]);
        let submission = Submission::new(Instant::now() + Duration::from_secs(3));
        let error = submit_fixture(url, &submission).unwrap_err();
        server.join().unwrap();
        assert!(matches!(
            error,
            subspace_core::http::Error::Status { status: 502, .. }
        ));
        assert_eq!(submission.rejection_status(), Some(code));
        assert_eq!(submission.expire(), SubmissionTimeout::NotSent);
    }
}

#[test]
fn timeouts_and_server_errors_remain_ambiguous_without_reposting() {
    for code in [408, 500, 502, 503] {
        let (url, server) = post_responses(vec![(code, r#"{"message":"Unavailable"}"#)]);
        let submission = Submission::new(Instant::now() + Duration::from_secs(3));
        assert!(submit_fixture(url, &submission).is_err());
        server.join().unwrap();
        assert_eq!(submission.rejection_status(), None);
        assert_eq!(submission.expire(), SubmissionTimeout::Unknown);
    }
}

#[test]
fn only_the_final_version_response_decides_rejection() {
    for code in [422, 503, 201] {
        let body = if code == 201 {
            r#"{"id":"fixture"}"#
        } else {
            "{}"
        };
        let (url, server) = post_responses(vec![
            (400, r#"{"message":"Unsupported API version"}"#),
            (code, body),
        ]);
        let submission = Submission::new(Instant::now() + Duration::from_secs(3));
        let result = submit_fixture(url, &submission);
        server.join().unwrap();
        assert_eq!(result.is_ok(), code == 201);
        assert_eq!(submission.rejection_status(), (code == 422).then_some(422));
        if code == 503 {
            assert_eq!(submission.expire(), SubmissionTimeout::Unknown);
        }
    }
}

#[test]
fn unrelated_rest_posts_keep_the_existing_error_mapping() {
    let (url, server) = post_responses(vec![(422, "{}")]);
    let credentials = Credentials::new(&Config::default(), TestEnv, NoCli);
    let credential = credentials.github(Some("test-user")).unwrap();
    let error = crate::transport::post_rest_json(
        &format!("{url}/agents/repos/example/one/tasks"),
        &credential,
        "test-user",
        "{}",
        "2022-11-28",
    )
    .unwrap_err();
    server.join().unwrap();
    assert!(matches!(
        error,
        subspace_core::http::Error::Status { status: 502, .. }
    ));
}

#[test]
fn an_expired_version_fallback_keeps_the_known_rejection_without_another_post() {
    let (listener, url) = fixture_listener();
    let submission = Submission::new(Instant::now() + Duration::from_secs(3));
    let attempt = submission.clone();
    let server = std::thread::spawn(move || {
        let mut stream = read_post(&listener, "POST /agents/repos/");
        stream
            .set_write_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        assert_eq!(attempt.expire(), SubmissionTimeout::Unknown);
        let body = r#"{"message":"Unsupported API version"}"#;
        write!(
            stream,
            "HTTP/1.1 400 Fixture\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert!(
            listener.accept().is_err(),
            "expired fallback must not dispatch"
        );
    });
    assert!(submit_fixture(url, &submission).is_err());
    server.join().unwrap();
    assert_eq!(submission.rejection_status(), Some(400));
    assert_eq!(submission.expire(), SubmissionTimeout::NotSent);
}

#[test]
fn a_success_status_with_invalid_json_remains_unknown() {
    let (url, server) = post_responses(vec![(201, "not JSON")]);
    let submission = Submission::new(Instant::now() + Duration::from_secs(3));
    assert!(submit_fixture(url, &submission).is_err());
    server.join().unwrap();
    assert_eq!(submission.rejection_status(), None);
    assert_eq!(submission.expire(), SubmissionTimeout::Unknown);
}

#[test]
fn an_inflight_post_uses_the_remaining_budget_and_keeps_an_unknown_outcome() {
    let (listener, url) = fixture_listener();
    let (entered, observed) = mpsc::channel();
    let (release, blocked) = mpsc::channel();
    let server = std::thread::spawn(move || blocked_post(listener, entered, blocked));
    let credentials = Credentials::new(&Config::default(), TestEnv, NoCli);
    let client = Client::new(Arc::new(credentials)).with_api_url(url);
    let submission = Submission::new(Instant::now() + Duration::from_secs(2));
    let attempt = submission.clone();
    let (finished, result) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        let posted = super::post(
            &client,
            "test-user",
            "/agents/repos/example/test-only/tasks",
            serde_json::json!({"prompt":"test-only prompt"}),
            &attempt,
        );
        finished.send(posted).unwrap();
    });
    observed.recv_timeout(Duration::from_secs(3)).unwrap();
    let received = result.recv_timeout(Duration::from_secs(5));
    release.send(()).unwrap();
    worker.join().unwrap();
    server.join().unwrap();
    assert!(
        matches!(received, Ok(Err(_))),
        "POST must stop waiting before the held server response: {received:?}"
    );
    assert_eq!(submission.expire(), SubmissionTimeout::Unknown);
    assert_eq!(submission.begin_dispatch(), Err(SubmissionTimeout::Unknown));
}

#[test]
fn an_authoritative_unauthorized_post_preserves_its_rejection_status() {
    let mock = Mock::new(|request| match request.path.as_str() {
        "/graphql" => (
            200,
            json!({"data":{"viewer":{"login":"example-user","id":"U_example"}}}).to_string(),
        ),
        "/agents/repos/example/one/tasks" => {
            (401, json!({"message":"Bad credentials"}).to_string())
        }
        _ => (404, "{}".into()),
    });
    let credentials = Credentials::new(&Config::default(), TestEnv, NoCli)
        .with_signed_in(SignedInAccounts::memory());
    credentials
        .sign_in("example-user", &Secret::new("fixture"))
        .unwrap();
    let client = Client::new(Arc::new(credentials))
        .with_api_url(mock.base_url())
        .with_work_account(Some("example-user".into()));
    let submission = Submission::default();
    let input = StartTask {
        repo: "example/one".into(),
        prompt: "Test-only task prompt".into(),
        model: None,
        base_ref: Some("main".into()),
        create_pull_request: false,
        subject: None,
    };
    let result = client.start_copilot_agent_task_with_submission(
        &input,
        &TaskScope {
            configured_repos: vec!["example/one".into()],
        },
        &submission,
    );
    assert!(result.is_err());
    assert_eq!(
        submission.rejection_status(),
        Some(subspace_core::http::status::UNAUTHORIZED)
    );
    assert!(submission.was_dispatched());
}
