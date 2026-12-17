//! Blocking Session Flow reads over `FleetClient::get_json`.

use url::Url;

use super::{
    SessionDiff, SessionFlowAge, SessionFlowGraph, SessionTranscriptPage, TranscriptQuery,
};
use crate::activity::AgentActivity;
use crate::{Error, FleetAddress, FleetClient};

const MAX_SESSION_FLOW_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SESSION_TRANSCRIPT_BYTES: u64 = 16 * 1024 * 1024;
const MAX_SESSION_DIFF_BYTES: u64 = 16 * 1024 * 1024;
const MAX_CREW_ACTIVITY_BYTES: u64 = 128 * 1024 * 1024;
const MAX_SESSION_ID_LEN: usize = 512;
const MAX_TRANSCRIPT_LIMIT: u16 = 50;

fn valid_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id.len() <= MAX_SESSION_ID_LEN
        && session_id != "."
        && session_id != ".."
        && !session_id
            .chars()
            .any(|ch| ch == '/' || ch == '\\' || ch.is_control())
}

fn flow_url(address: &FleetAddress, age: SessionFlowAge) -> Result<Url, Error> {
    let mut url = address.url(&["session-flow"])?;
    url.query_pairs_mut().append_pair("age", age.query_value());
    Ok(url)
}

fn transcript_url(
    address: &FleetAddress,
    session_id: &str,
    query: TranscriptQuery<'_>,
) -> Result<Url, Error> {
    if !valid_session_id(session_id) {
        return Err(Error::NotFound);
    }
    let mut url = address.url(&["session-flow", "sessions", session_id, "transcript"])?;
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("detail", query.detail.query_value());
        if let Some(limit) = query.limit {
            pairs.append_pair("limit", &limit.clamp(1, MAX_TRANSCRIPT_LIMIT).to_string());
        }
        if let Some(cursor) = query.cursor.filter(|value| !value.is_empty()) {
            pairs.append_pair("cursor", cursor);
        }
    }
    Ok(url)
}

fn diff_url(address: &FleetAddress, session_id: &str) -> Result<Url, Error> {
    if !valid_session_id(session_id) {
        return Err(Error::NotFound);
    }
    address.url(&["session-flow", "sessions", session_id, "diff"])
}

fn optional_not_found<T>(result: Result<T, Error>) -> Result<Option<T>, Error> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(Error::NotFound) => Ok(None),
        Err(error) => Err(error),
    }
}

impl FleetClient {
    /// `GET /api/v1/session-flow?age=...`: returns `Ok(None)` when the gateway
    /// does not enable or support Session Flow (`404`).
    pub fn session_flow(&self, age: SessionFlowAge) -> Result<Option<SessionFlowGraph>, Error> {
        let url = flow_url(self.address(), age)?;
        optional_not_found(self.get_json(&url, MAX_SESSION_FLOW_BYTES, Error::InvalidResponse))
    }

    /// `GET /api/v1/session-flow/sessions/{sessionId}/transcript`: returns `Ok(None)`
    /// when the session or route is unavailable (`404`).
    pub fn session_transcript(
        &self,
        session_id: &str,
        query: TranscriptQuery<'_>,
    ) -> Result<Option<SessionTranscriptPage>, Error> {
        if !valid_session_id(session_id) {
            return Ok(None);
        }
        let url = transcript_url(self.address(), session_id, query)?;
        optional_not_found(self.get_json(
            &url,
            MAX_SESSION_TRANSCRIPT_BYTES,
            Error::InvalidResponse,
        ))
    }

    /// `GET /api/v1/session-flow/sessions/{sessionId}/diff`: returns `Ok(None)`
    /// when the session or route is unavailable (`404`).
    pub fn session_diff(&self, session_id: &str) -> Result<Option<SessionDiff>, Error> {
        if !valid_session_id(session_id) {
            return Ok(None);
        }
        let url = diff_url(self.address(), session_id)?;
        optional_not_found(self.get_json(&url, MAX_SESSION_DIFF_BYTES, Error::InvalidResponse))
    }

    /// `GET /api/v1/ships/{ship}/crew/{member}/activity`: live activity snapshot
    /// for one crew worker (and its child sub-agents / nested sub-sessions).
    pub fn crew_activity(
        &self,
        ship: &str,
        member: &str,
        turn: Option<&str>,
    ) -> Result<AgentActivity, Error> {
        let mut url = self
            .address()
            .url(&["ships", ship, "crew", member, "activity"])?;
        if let Some(turn) = turn {
            url.query_pairs_mut().append_pair("turn", turn);
        }
        let activity: AgentActivity =
            self.get_json(&url, MAX_CREW_ACTIVITY_BYTES, Error::InvalidResponse)?;
        if activity.agent.id != ship || activity.agent.member.as_deref() != Some(member) {
            return Err(Error::InvalidResponse);
        }
        Ok(activity)
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead as _, BufReader, Write as _};
    use std::net::TcpListener;
    use std::thread;

    use subspace_framework::core::Secret;

    use crate::session_flow::{
        SessionDiff, SessionDiffStatus, SessionFlowAge, SessionFlowEdgeKind, SessionFlowGraph,
        SessionFlowRole, SessionFlowStatus, SessionFlowTransport, SessionTranscriptItem,
        SessionTranscriptPage, TranscriptDetailParam, TranscriptQuery,
    };
    use crate::{Error, FleetAddress, FleetClient};

    fn serve_once(response: &'static str) -> (FleetAddress, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(stream.try_clone().expect("clone"));
            let mut head = String::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).expect("read");
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                head.push_str(&line);
            }
            stream.write_all(response.as_bytes()).expect("write");
            head
        });
        let address = FleetAddress::parse(&format!("http://127.0.0.1:{port}")).expect("addr");
        (address, handle)
    }

    #[test]
    fn forward_compatible_serde_handles_unknown_fields_and_variants() {
        let flow: SessionFlowGraph = serde_json::from_str(
            r##"{
                "apiVersion": 1,
                "generatedAt": 1750000000000,
                "fleetName": "Aurora",
                "age": "99d",
                "futureField": true,
                "sessions": [{
                    "id": "ses_1",
                    "sessionId": "ses_1",
                    "agentId": "lark",
                    "name": "Captain Lark",
                    "role": "future_role",
                    "status": "future_status",
                    "backend": "opencode",
                    "diffsSupported": true,
                    "streamSupported": true,
                    "children": []
                }],
                "threads": [{
                    "id": "irc:#bridge:root",
                    "transport": "matrix",
                    "channel": "#bridge",
                    "rootId": "root",
                    "edges": [{
                        "id": "e1",
                        "source": "a",
                        "target": "b",
                        "kind": "future_edge"
                    }]
                }]
            }"##,
        )
        .expect("deserialize flow");
        assert_eq!(flow.age, SessionFlowAge::Unknown);
        assert_eq!(flow.sessions[0].role, SessionFlowRole::Unknown);
        assert_eq!(flow.sessions[0].status, SessionFlowStatus::Unknown);
        assert_eq!(flow.threads[0].transport, SessionFlowTransport::Unknown);
        assert_eq!(flow.threads[0].edges[0].kind, SessionFlowEdgeKind::Unknown);

        let transcript: SessionTranscriptPage = serde_json::from_str(
            r#"{
                "apiVersion": 1,
                "sessionId": "ses_1",
                "agentId": "lark",
                "detail": "future",
                "turns": [{
                    "id": "t1",
                    "items": [
                        {"kind": "prompt", "author": "operator", "text": "hello"},
                        {"kind": "futureItem", "payload": 123}
                    ]
                }]
            }"#,
        )
        .expect("deserialize transcript");
        assert_eq!(transcript.detail, TranscriptDetailParam::Unknown);
        assert_eq!(transcript.turns[0].items.len(), 2);
        assert!(transcript.turns[0].items[1] == SessionTranscriptItem::Unknown);

        let diff: SessionDiff = serde_json::from_str(
            r#"{
                "apiVersion": 1,
                "sessionId": "ses_1",
                "agentId": "lark",
                "supported": true,
                "files": [{"path": "a.rs", "status": "renamed", "patch": "@@"}]
            }"#,
        )
        .expect("deserialize diff");
        assert_eq!(diff.files[0].status, SessionDiffStatus::Unknown);
    }

    #[test]
    fn http_reads_send_no_store_bearer_and_handle_404_and_401() {
        let (addr, server) = serve_once(concat!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n",
            r#"{"apiVersion":1,"generatedAt":1,"fleetName":"Aurora","age":"6h","sessions":[],"threads":[]}"#
        ));
        let client = FleetClient::new(addr, Secret::new("secret-token"));
        let flow = client
            .session_flow(SessionFlowAge::SixHours)
            .expect("ok")
            .expect("some");
        assert_eq!(flow.fleet_name, "Aurora");
        let head = server.join().expect("join");
        assert_eq!(
            head.lines().next().expect("req line"),
            "GET /api/v1/session-flow?age=6h HTTP/1.1"
        );
        assert!(
            head.lines()
                .any(|line| line.eq_ignore_ascii_case("cache-control: no-store"))
        );
        assert!(
            head.lines()
                .any(|line| line.eq_ignore_ascii_case("authorization: Bearer secret-token"))
        );

        let (addr_404, server_404) =
            serve_once("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        let client_404 = FleetClient::new(addr_404, Secret::new("secret-token"));
        assert!(
            client_404
                .session_flow(SessionFlowAge::TwentyFourHours)
                .expect("ok none")
                .is_none()
        );
        let _ = server_404.join();

        let (addr_401, server_401) =
            serve_once("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        let client_401 = FleetClient::new(addr_401, Secret::new("bad-token"));
        assert_eq!(
            client_401
                .session_transcript("ses_1", TranscriptQuery::default())
                .err(),
            Some(Error::TokenRefused)
        );
        let _ = server_401.join();

        // Reject path-traversal session IDs client-side before sending HTTP.
        let dummy = FleetAddress::parse("http://127.0.0.1:9").expect("addr");
        let dummy_client = FleetClient::new(dummy, Secret::new("tok"));
        assert!(
            dummy_client
                .session_diff("../etc/passwd")
                .expect("404 mapped to none")
                .is_none()
        );
    }
}
