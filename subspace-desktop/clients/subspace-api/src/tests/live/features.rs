//! The server's features are asked for once while a stream would tell of a
//! change, and an answer that something has overtaken is not used.
use super::{
    UPDATES,
    channel_statuses::next,
    client,
    gate::Gate,
    server::{Server, route},
    sse,
};
use crate::{
    Client, Error,
    channel_status::{ChannelUpdate, ChannelUpdates},
    documents::{
        ArchiveChildren, CoreDocument, DocumentHomeRef, DocumentWriteError, TemplateTarget,
    },
    live,
    tests::documents::{DOCUMENT, core::document},
};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};

const ME: &str = "/api/v1/me";
const ISSUE: &str = "/api/v1/issues/SUB-1";
const FAVOURITE: &str = "/api/v1/me/document-favourites/document";

fn me(features: &[&str]) -> (u16, String) {
    let me = json!({"userId":"me","kind":"human","displayName":"Ada Fixture","features":features});
    (200, me.to_string())
}

/// An API that answers a route with the status the test gives it.
fn refusing() -> (Arc<Mutex<BTreeMap<&'static str, u16>>>, Server) {
    let refused: Arc<Mutex<BTreeMap<&str, u16>>> = Arc::default();
    let statuses = refused.clone();
    let server = Server::new(move |seen| {
        let path = route(&seen.path);
        if let Some(status) = statuses.lock().unwrap().get(path) {
            return (*status, "{}".into());
        }
        match path {
            ME => me(&["documentComments", "documentFavourites"]),
            UPDATES => sse(seen),
            _ => (200, "{}".into()),
        }
    });
    (refused, server)
}

async fn announcing(server: &Server, updates: &mut ChannelUpdates) -> super::Peer {
    let mut peer = server.own_peer();
    peer.announcing();
    assert_eq!(next(updates).await, Some(ChannelUpdate::Announcing));
    peer
}

/// How often the server was asked after two parts of the app wanted to know.
fn asked(client: &Client, server: &Server) -> usize {
    for _ in 0..2 {
        assert!(client.supports_document_comments().unwrap());
    }
    server.count("GET", ME)
}

#[tokio::test(flavor = "multi_thread")]
async fn the_features_are_kept_only_while_a_stream_would_tell_of_a_change() {
    let (_, server) = refusing();
    let client = client(&server);
    assert_eq!(asked(&client, &server), 2, "no stream would tell");
    let mut updates = client.follow_channel_statuses().unwrap();
    let mut peer = announcing(&server, &mut updates).await;
    assert_eq!(asked(&client, &server), 3);
    assert_eq!(asked(&client, &server), 3);
    peer.chunk(b"event: accessChanged\ndata: null\n\n");
    assert_eq!(next(&mut updates).await, Some(ChannelUpdate::AccessChanged));
    assert_eq!(asked(&client, &server), 4);
    peer.close();
    assert_eq!(next(&mut updates).await, Some(ChannelUpdate::Lost));
    assert_eq!(asked(&client, &server), 6);
    // The stream may have opened to another server.
    let _peer = announcing(&server, &mut updates).await;
    assert_eq!(asked(&client, &server), 7);
    // Who is signed in is asked each time.
    client.me().unwrap();
    client.me().unwrap();
    assert_eq!(server.count("GET", ME), 9);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stream_that_is_not_ready_yet_keeps_nothing() {
    let (_, server) = refusing();
    let client = client(&server);
    let http = live::http_client(&client).unwrap();
    let projects = BTreeSet::new();
    let mut stream = live::connect(&http, &client, &projects, true, None)
        .await
        .unwrap();
    assert_eq!(asked(&client, &server), 2);
    server.own_peer().announcing();
    stream.ready().await.unwrap();
    assert_eq!(asked(&client, &server), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_request_or_stream_asks_again() {
    let (refused, server) = refusing();
    let client = client(&server);
    let mut updates = client.follow_channel_statuses().unwrap();
    let _peer = announcing(&server, &mut updates).await;
    for (status, expected) in [(404, 1), (500, 1), (401, 2), (403, 3)] {
        refused.lock().unwrap().insert(ISSUE, status);
        assert!(client.issue("SUB-1").is_err());
        assert_eq!(asked(&client, &server), expected, "after {status}");
    }
    let http = live::http_client(&client).unwrap();
    for (status, expected) in [(400, 3), (401, 4), (403, 5)] {
        refused.lock().unwrap().insert(UPDATES, status);
        let second = live::connect(&http, &client, &BTreeSet::new(), true, None).await;
        assert!(second.is_err());
        assert_eq!(asked(&client, &server), expected, "after {status}");
    }
    // A follower that starts again after a refusal opened another stream.
    refused.lock().unwrap().clear();
    let mut second = client.follow_channel_statuses().unwrap();
    let _second = announcing(&server, &mut second).await;
    assert_eq!(asked(&client, &server), 6);
}

#[test]
fn an_answer_overtaken_on_its_way_is_asked_for_again_by_each_who_waits() {
    let (gate, hold) = Gate::new();
    let asked = AtomicUsize::new(0);
    let server = Server::new(move |_| {
        if asked.fetch_add(1, Ordering::SeqCst) >= 2 {
            return me(&["documentComments"]);
        }
        hold.pass();
        me(&[])
    });
    let client = client(&server);
    let _stream = client.open_stream();
    std::thread::scope(|scope| {
        let waiting = [(); 2].map(|()| scope.spawn(|| client.supports_document_comments()));
        // Moved here, it opens before the scope waits for the two.
        let gate = gate;
        gate.holds(2);
        client.features.retire();
        drop(gate);
        for answer in waiting {
            assert_eq!(answer.join().unwrap(), Ok(true));
        }
    });
}

#[test]
fn a_write_does_not_go_by_an_answer_that_another_reader_got() {
    let (gate, hold) = Gate::new();
    let asked = AtomicUsize::new(0);
    let server = Server::new(move |seen| {
        if route(&seen.path) != ME {
            return (200, "{}".into());
        }
        match asked.fetch_add(1, Ordering::SeqCst) {
            0 => hold.pass(),
            1 => {}
            _ => return (401, "{}".into()),
        }
        me(&["documentFavourites"])
    });
    let client = client(&server);
    let _stream = client.open_stream();
    std::thread::scope(|scope| {
        let write = scope.spawn(|| client.set_document_favourite("document", None));
        // Moved here, it opens before the scope waits for the write.
        let gate = gate;
        gate.holds(1);
        // The write has to ask again, and a reader asks before it does.
        client.features.retire();
        assert!(client.supports_document_favourites().unwrap());
        drop(gate);
        assert!(matches!(
            write.join().unwrap(),
            Err(DocumentWriteError::Read(Error::SignInNeeded))
        ));
    });
    assert_eq!(server.count("PUT", FAVOURITE), 0);
}

#[test]
fn a_write_checks_every_feature_that_it_needs_in_its_own_answer() {
    type Write = fn(&Client) -> Result<CoreDocument, DocumentWriteError>;
    let writes: [Write; 2] = [
        |client| client.archive_document(DOCUMENT, 7, Some(ArchiveChildren::Archive)),
        |client| {
            let home = DocumentHomeRef::Initiative("initiative");
            let target = TemplateTarget::Child {
                home,
                parent: DOCUMENT,
            };
            client.create_document_from_template(target, "Runbook", "template", None)
        },
    ];
    for write in writes {
        let nesting = Arc::new(AtomicBool::new(true));
        let nested = nesting.clone();
        let server = Server::new(move |seen| match route(&seen.path) {
            ME if nested.load(Ordering::SeqCst) => {
                me(&["documents", "documentTemplates", "documentNesting"])
            }
            ME => me(&["documents", "documentTemplates"]),
            _ => (200, document(7, 1, "Text").to_string()),
        });
        let client = client(&server);
        let _stream = client.open_stream();
        assert!(client.supports_document_nesting().unwrap());
        nesting.store(false, Ordering::SeqCst);
        assert!(matches!(
            write(&client),
            Err(DocumentWriteError::Read(Error::Unsupported))
        ));
        assert_eq!(server.sent("POST"), 0);
        assert_eq!(server.count("GET", ME), 2, "one answer for the write");
    }
}

#[test]
fn a_write_finds_out_that_the_service_is_gone_before_it_is_sent() {
    let (refused, server) = refusing();
    let client = client(&server);
    let _stream = client.open_stream();
    assert!(client.supports_document_favourites().unwrap());
    for (status, error) in [(401, Error::SignInNeeded), (0, Error::Network)] {
        refused.lock().unwrap().insert(ME, status);
        assert!(matches!(
            client.set_document_favourite("document", None),
            Err(DocumentWriteError::Read(found)) if found == error
        ));
    }
    assert_eq!(server.count("PUT", FAVOURITE), 0);
}
