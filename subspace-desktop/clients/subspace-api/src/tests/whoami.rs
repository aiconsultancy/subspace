//! One answer to who is signed in serves everyone who asks, for as long as
//! nothing says that it may have changed.
use std::sync::Arc;
use std::sync::atomic::{AtomicU16, Ordering};

use serde_json::json;
use subspace_framework::client_test_support::Mock;

use super::common;
use crate::{Client, Error, documents::DocumentWriteError};

const ME: &str = "/api/v1/me";

/// A client that follows live updates, as the app's do.
fn client(mock: &Mock) -> Client {
    Client::loopback(&format!("{}/api", mock.base_url()), None).unwrap()
}

fn asked(mock: &Mock) -> usize {
    let requests = mock.requests();
    requests.iter().filter(|seen| seen.path == ME).count()
}

/// An API that answers `route` with a status the test can change.
fn answering(route: &'static str) -> (Arc<AtomicU16>, Mock) {
    let status = Arc::new(AtomicU16::new(200));
    let answer = status.clone();
    let mock = Mock::new(move |request| match answer.load(Ordering::SeqCst) {
        refused if refused != 200 && request.path == route => (refused, "{}".into()),
        _ => common(request),
    });
    (status, mock)
}

#[test]
fn everyone_who_asks_at_start_up_shares_one_answer() {
    let mock = Mock::new(common);
    let client = client(&mock);
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| assert_eq!(client.clone().me().unwrap().user_id, "me"));
        }
    });
    assert_eq!(asked(&mock), 1);
    // A check of who is signed in now does not rest on that answer.
    client.me_afresh().unwrap();
    client.me().unwrap();
    assert_eq!(asked(&mock), 2);
}

#[test]
fn a_refused_request_asks_again() {
    let (status, mock) = answering("/api/v1/issues/SUB-1");
    let client = client(&mock);
    client.me().unwrap();
    for (refusal, expected) in [(404, 1), (500, 1), (401, 2), (403, 3)] {
        status.store(refusal, Ordering::SeqCst);
        assert!(client.issue("SUB-1").is_err());
        client.me().unwrap();
        assert_eq!(asked(&mock), expected, "after {refusal}");
    }
}

#[test]
fn a_failure_is_not_kept_as_the_answer() {
    let (status, mock) = answering(ME);
    let client = client(&mock);
    status.store(500, Ordering::SeqCst);
    assert!(client.me().is_err());
    status.store(200, Ordering::SeqCst);
    client.me().unwrap();
    client.me().unwrap();
    assert_eq!(asked(&mock), 2);
}

#[test]
fn a_write_finds_out_that_the_service_is_gone_before_it_is_sent() {
    let status = Arc::new(AtomicU16::new(200));
    let answer = status.clone();
    let me = json!({"userId":"me","kind":"human","displayName":"Ada Fixture",
        "features":["documents","documentFavourites"]})
    .to_string();
    let mock = Mock::new(move |_| (answer.load(Ordering::SeqCst), me.clone()));
    let client = client(&mock);
    assert!(client.supports_document_favourites().unwrap());
    // From here on every connection drops.
    status.store(0, Ordering::SeqCst);
    assert!(matches!(
        client.set_document_favourite("document", None),
        Err(DocumentWriteError::Read(Error::Network))
    ));
    assert!(mock.requests().iter().all(|seen| seen.method == "GET"));
}
