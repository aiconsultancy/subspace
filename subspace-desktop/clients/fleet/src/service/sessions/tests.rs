use std::sync::Arc;

use gpui_kit::TestAppContext;
use serde_json::json;

use super::*;
use crate::TokenStore;

const ORIGIN: &str = "https://fleet.example.com";

fn issued(origin: &str, session: &str, expires_in: u64) -> StargateSession {
    serde_json::from_value(json!({ "origin": origin, "session": session, "expiresIn": expires_in }))
        .unwrap()
}

#[test]
fn a_session_needs_its_registered_https_origin_and_an_unexpired_token() {
    let start = Instant::now();
    for (registered, returned) in [
        (ORIGIN, "https://other.example.com"),
        ("http://fleet.example.com", "http://fleet.example.com"),
        (
            "https://fleet.example.com/path",
            "https://fleet.example.com/path",
        ),
        ("https://fleet.example.com/", "https://fleet.example.com/"),
    ] {
        assert!(Session::issued(registered, issued(returned, "session", 300), start).is_none());
    }
    assert!(Session::issued(ORIGIN, issued(ORIGIN, "session", 0), start).is_none());
    assert!(Session::issued(ORIGIN, issued(ORIGIN, " session", 300), start).is_none());
    let session = Session::issued(ORIGIN, issued(ORIGIN, "session", 600), start).unwrap();
    assert_eq!(session.expires, start + MAX_LIFETIME);
}

#[test]
fn a_native_client_refuses_an_expired_or_superseded_session() {
    let start = Instant::now();
    let mut session = Session::issued(ORIGIN, issued(ORIGIN, "session", 300), start).unwrap();
    session.expires = start;
    assert_eq!(session.client().err(), Some(FleetState::ManagedUnavailable));
    session.expires = start + MAX_LIFETIME;
    session.account = Some(signed_in_generation().map_or(0, |account| account.wrapping_add(1)));
    assert_eq!(session.client().err(), Some(FleetState::ManagedUnavailable));
}

#[gpui_kit::test]
fn managed_refresh_replaces_the_bridge_and_native_token_without_falling_back(
    cx: &mut TestAppContext,
) {
    let api = cx.new(|_| FleetApi::new(Arc::new(TokenStore::memory())));
    api.update(cx, |api, cx| {
        api.fleets.push(FleetRecord::new(
            "fleet",
            "Fleet",
            Some("https://other.example.com".into()),
        ));
        api.reads.sessions.insert(
            "fleet".into(),
            Read {
                access: Access::Checking,
                _task: Task::ready(()),
            },
        );
        let start = Instant::now();
        for token in ["first-session", "fresh-session"] {
            let session = Session::issued(ORIGIN, issued(ORIGIN, token, 300), start);
            api.apply_session("fleet", Access::Managed(session), cx);
            let client = api.client("fleet").ok().unwrap();
            assert_eq!(client.address().as_str(), ORIGIN);
            assert_eq!(client.authorization().unwrap().unwrap().expose(), token);
            let shared = api.shared_fleets();
            assert_eq!(shared[0].endpoint.as_deref(), Some(ORIGIN));
            assert_eq!(shared[0].token.as_ref().unwrap().expose(), token);
            assert!(shared[0].managed);
        }
        api.apply_session("fleet", Access::Direct, cx);
        assert_eq!(
            api.client("fleet").err(),
            Some(FleetState::ManagedUnavailable)
        );
        assert!(api.shared_fleets()[0].token.is_none());
    });
}
