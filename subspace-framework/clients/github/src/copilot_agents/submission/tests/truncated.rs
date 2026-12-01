//! Header evidence survives incomplete bodies without authorising a retry.

use std::time::{Duration, Instant};

use subspace_core::copilot_agent_tasks::{Submission, SubmissionTimeout};

use super::{fixture_listener, read_post, submit_fixture, write_response};

fn truncated_response(code: u16) -> (String, std::thread::JoinHandle<()>) {
    let (listener, url) = fixture_listener();
    let server = std::thread::spawn(move || {
        let mut stream = read_post(&listener, "POST /agents/repos/");
        let body = r#"{"message":"Unsupported API version"}"#;
        write_response(&mut stream, code, body, body.len() + 64);
        stream.shutdown(std::net::Shutdown::Both).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert!(
            listener.accept().is_err(),
            "truncated responses must not retry"
        );
    });
    (url, server)
}

#[test]
fn truncated_bodies_keep_header_rejections_but_never_trigger_version_fallback() {
    for code in [422, 400, 201, 408, 503] {
        let (url, server) = truncated_response(code);
        let submission = Submission::new(Instant::now() + Duration::from_secs(3));
        let error = submit_fixture(url, &submission).unwrap_err();
        server.join().unwrap();
        assert!(matches!(error, subspace_core::http::Error::Network(_)));
        let rejected = code == 422 || code == 400;
        assert_eq!(submission.rejection_status(), rejected.then_some(code));
        assert_eq!(
            submission.expire(),
            if rejected {
                SubmissionTimeout::NotSent
            } else {
                SubmissionTimeout::Unknown
            }
        );
    }
}
