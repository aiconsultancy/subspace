//! Bounded crew reads against loopback replies of known size.

use std::io::{BufRead as _, BufReader, Write as _};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use serde_json::json;
use subspace_framework::core::Secret;

use super::TOKEN;
use crate::{Error, FleetAddress, FleetClient, crew_detail_json_limit, model::ShipDetail};

#[test]
fn a_stable_one_context_partial_roster_can_read_four_full_contexts() {
    let roster: ShipDetail = serde_json::from_value(json!({
        "crew": {"people": 20, "partial": true},
        "crewMembers": [{"id": "wren", "contexts": [{"project": null}]}],
    }))
    .unwrap();
    let count = roster.crew_members[0].contexts.len();
    let text = "🌊".repeat(64_000);
    let task = json!({"id": "task_chart", "summary": text, "progress": text});
    let contexts: Vec<_> = [None, Some("maps"), Some("harbour"), Some("charts")]
        .into_iter()
        .map(|project| {
            json!({"project": project, "current": task, "lastOutcome": task, "recent": vec![&task; 8]})
        })
        .collect();
    let json =
        json!({"ship":"lark", "taskText":"full", "member":{"id":"wren", "contexts": contexts}})
            .to_string();
    assert!((json.len() as u64) > crew_detail_json_limit(count));

    let (client, stop, server) = serve(move |stream| {
        headers(stream, "200 OK", json.len() as u64);
        // The client can close the first connection when it reaches its cap.
        let _ = stream.write_all(json.as_bytes());
    });
    let reply = client.crew("lark", "wren", count, roster.ship.crew.unwrap().partial);
    drop(stop);
    assert_eq!(server.join().unwrap(), 2);
    let reply = reply.unwrap();
    assert!(reply.has_full_task_text());
    assert_eq!(reply.json_limit(), Some(128 << 20));
    assert_eq!(reply.member.contexts.len(), 4);
    for context in reply.member.contexts {
        let task = context.current.unwrap();
        assert_eq!(task.summary, text);
        assert_eq!(task.progress, text);
    }
}

#[test]
fn a_body_beyond_the_nine_context_cap_stops_after_one_retry() {
    let bytes = (128 << 20) + 1;
    let (client, stop, server) = serve(move |stream| padding(stream, bytes));
    let reply = client.crew("lark", "wren", 1, true);
    drop(stop);
    assert_eq!(server.join().unwrap(), 2);
    assert_eq!(reply, Err(Error::CrewDetailTooLarge));
}

// qual:test_helper — one read at the cap for each roster completeness.
fn read_at_cap(partial: bool, contexts: usize, bytes: u64) -> Result<crate::CrewDetail, Error> {
    let (client, stop, server) = serve(move |stream| padding(stream, bytes));
    let reply = client.crew("lark", "wren", contexts, partial);
    drop(stop);
    assert_eq!(server.join().unwrap(), 1, "partial roster: {partial}");
    reply
}

#[test]
fn a_partial_read_already_at_the_nine_context_cap_never_retries() {
    assert_eq!(
        read_at_cap(true, 9, (128 << 20) + 1),
        Err(Error::CrewDetailTooLarge)
    );
}

#[test]
fn a_complete_read_already_at_the_nine_context_cap_never_retries() {
    assert_eq!(
        read_at_cap(false, 9, (128 << 20) + 1),
        Err(Error::CrewDetailTooLarge)
    );
}

#[test]
fn complete_rosters_do_not_retry_an_over_limit_read() {
    let bytes = crew_detail_json_limit(1) + 1;
    let (client, stop, server) = serve(move |stream| padding(stream, bytes));
    let reply = client.crew("lark", "wren", 1, false);
    drop(stop);
    assert_eq!(server.join().unwrap(), 1);
    assert_eq!(reply, Err(Error::CrewDetailOverRosterLimit));
}

#[test]
fn partial_rosters_do_not_retry_malformed_json_or_a_missing_route() {
    for (status, bytes, error) in [
        ("200 OK", "{", Error::InvalidResponse),
        ("404 Not Found", "", Error::NotFound),
    ] {
        let (client, stop, server) = serve(move |stream| {
            headers(stream, status, bytes.len() as u64);
            stream.write_all(bytes.as_bytes()).unwrap();
        });
        let reply = client.crew("lark", "wren", 1, true);
        drop(stop);
        assert_eq!(server.join().unwrap(), 1);
        assert_eq!(reply, Err(error));
    }
}

fn headers(stream: &mut TcpStream, status: &str, length: u64) {
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
}

fn padding(stream: &mut TcpStream, bytes: u64) {
    headers(stream, "200 OK", bytes);
    let chunk = [b' '; 64 * 1024];
    let mut left = bytes;
    while left > 0 {
        let count = left.min(chunk.len() as u64) as usize;
        if stream.write_all(&chunk[..count]).is_err() {
            return;
        }
        left -= count as u64;
    }
}

fn serve(
    mut reply: impl FnMut(&mut TcpStream) + Send + 'static,
) -> (FleetClient, mpsc::Sender<()>, thread::JoinHandle<usize>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address =
        FleetAddress::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    listener.set_nonblocking(true).unwrap();
    let (stop, done) = mpsc::channel::<()>();
    let server = thread::spawn(move || {
        let mut count = 0;
        loop {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    read_request(&mut stream);
                    reply(&mut stream);
                    count += 1;
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if done.recv_timeout(Duration::from_millis(5))
                        != Err(mpsc::RecvTimeoutError::Timeout)
                    {
                        return count;
                    }
                }
                Err(error) => panic!("loopback accept: {error}"),
            }
        }
    });
    (FleetClient::new(address, Secret::new(TOKEN)), stop, server)
}

fn read_request(stream: &mut TcpStream) {
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    assert_eq!(line.trim_end(), "GET /api/v1/ships/lark/crew/wren HTTP/1.1");
    loop {
        line.clear();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0, "truncated request");
        if line == "\r\n" {
            return;
        }
    }
}
