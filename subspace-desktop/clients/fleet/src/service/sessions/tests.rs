use std::sync::Arc;

use gpui_kit::TestAppContext;
use serde_json::json;

use super::*;
use crate::TokenStore;
use crate::directory::TokenLoad;
use crate::tokens::SavedToken;

const ORIGIN: &str = "https://fleet.example.com";

fn issued(origin: &str, session: &str, expires_in: u64) -> StargateSession {
    serde_json::from_value(json!({ "origin": origin, "session": session, "expiresIn": expires_in }))
        .unwrap()
}

#[test]
fn a_session_needs_its_registered_https_origin_and_an_unexpired_token() {
    let start = SystemTime::now();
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
    let start = SystemTime::now();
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
                origin: None,
                renewal: SessionRenewal::default(),
                _task: Task::ready(()),
            },
        );
        let start = SystemTime::now();
        let mut previous = None;
        for (index, token) in ["first-session", "fresh-session"].into_iter().enumerate() {
            let session = Session::issued(
                ORIGIN,
                issued(ORIGIN, token, 300),
                start + Duration::from_secs(index as u64),
            );
            api.apply_session(
                "fleet",
                Access::Managed(session),
                FleetAddress::parse(ORIGIN).ok(),
                cx,
            );
            let client = api.client("fleet").ok().unwrap();
            assert_eq!(client.address().as_str(), ORIGIN);
            assert_eq!(client.authorization().unwrap().unwrap().expose(), token);
            let shared = api.shared_fleets();
            assert_eq!(shared[0].endpoint.as_deref(), Some(ORIGIN));
            assert_eq!(shared[0].token.as_ref().unwrap().expose(), token);
            assert!(shared[0].managed);
            let (_, access) = api.client_with_access("fleet").ok().unwrap();
            if let Some(old) = previous.as_ref() {
                assert!(old == &access && !access.same_credential(old));
            }
            previous = Some(access);
        }
        api.apply_session("fleet", Access::Transient, None, cx);
        assert_eq!(
            api.client("fleet").ok().unwrap().token().unwrap().expose(),
            "fresh-session"
        );
        api.apply_session("fleet", Access::Direct, None, cx);
        assert_eq!(
            api.client("fleet").err(),
            Some(FleetState::ManagedUnavailable)
        );
        assert!(api.shared_fleets()[0].token.is_none());
    });
}

#[gpui_kit::test]
fn an_account_switch_keeps_the_endpoint_fence_without_the_old_lease(cx: &mut TestAppContext) {
    let api = cx.new(|_| FleetApi::new(Arc::new(TokenStore::memory())));
    api.update(cx, |api, cx| {
        let recorded = FleetAddress::parse("https://recorded.example.com").unwrap();
        let fleet = FleetRecord::new("fleet", "Fleet", Some(recorded.as_str().to_owned()));
        api.fleets.push(fleet.clone());
        api.reads.sessions.insert("fleet".into(), pending_session());
        api.apply_session(
            "fleet",
            Access::Managed(Session::issued(
                ORIGIN,
                issued(ORIGIN, "old-session", 300),
                SystemTime::now(),
            )),
            FleetAddress::parse(ORIGIN).ok(),
            cx,
        );
        let changed =
            FleetRecord::new("fleet", "Fleet", Some("https://changed.example.com".into()));
        api.set_fleets(vec![changed], cx);
        api.set_fleets(Vec::new(), cx);
        assert!(api.shared_fleets().is_empty());
        assert_eq!(
            api.blocked_standalone_endpoints(),
            ["https://changed.example.com", ORIGIN, recorded.as_str()]
        );

        api.fleets.push(fleet);
        api.reads.sessions.insert("fleet".into(), pending_session());
        api.tokens.insert(
            "fleet".into(),
            TokenLoad::Saved(SavedToken::new(&recorded, Secret::new("saved"))),
        );
        assert_eq!(api.client("fleet").err(), Some(FleetState::Checking));
        api.apply_session("fleet", Access::Direct, None, cx);
        assert_eq!(
            api.client("fleet").err(),
            Some(FleetState::ManagedUnavailable)
        );
    });
}

#[gpui_kit::test]
fn an_assigned_fleet_cannot_use_manual_tokens_after_a_null_lookup(cx: &mut TestAppContext) {
    let api = cx.new(|_| FleetApi::new(Arc::new(TokenStore::memory())));
    let result = api.update(cx, |api, cx| {
        let address = FleetAddress::parse(ORIGIN).unwrap();
        api.fleets
            .push(FleetRecord::new("fleet", "Fleet", Some(ORIGIN.into())));
        api.reads.sessions.insert("fleet".into(), pending_session());
        api.tokens.insert(
            "fleet".into(),
            TokenLoad::Saved(SavedToken::new(&address, Secret::new("saved"))),
        );
        api.apply_session("fleet", Access::Direct, None, cx);
        assert!(api.fleet("fleet").unwrap().managed);
        assert_eq!(
            api.client("fleet").err(),
            Some(FleetState::ManagedUnavailable)
        );
        api.test_connection("fleet", Some(Secret::new("pasted")), cx)
    });
    assert!(matches!(
        cx.foreground_executor.block_test(result),
        Err(crate::TokenError::ManagedAccess)
    ));
}

#[gpui_kit::test]
fn an_expiry_retires_the_lease_and_bridge_token_without_a_refresh_result(cx: &mut TestAppContext) {
    let api = cx.new(|_| FleetApi::new(Arc::new(TokenStore::memory())));
    api.update(cx, |api, cx| {
        api.fleets
            .push(FleetRecord::new("fleet", "Fleet", Some(ORIGIN.into())));
        api.reads.sessions.insert("fleet".into(), pending_session());
        let start = SystemTime::now();
        api.apply_session(
            "fleet",
            Access::Managed(Session::issued(
                ORIGIN,
                issued(ORIGIN, "session", 300),
                start,
            )),
            FleetAddress::parse(ORIGIN).ok(),
            cx,
        );
        let rev = api.directory_revision();
        api.retire_expired(start + MAX_LIFETIME, cx);
        assert_eq!(
            api.client("fleet").err(),
            Some(FleetState::ManagedUnavailable)
        );
        assert!(api.shared_fleets()[0].token.is_none());
        assert_ne!(api.directory_revision(), rev);
    });
}

fn pending_session() -> Read {
    Read {
        access: Access::Checking,
        origin: None,
        renewal: SessionRenewal::default(),
        _task: Task::ready(()),
    }
}
