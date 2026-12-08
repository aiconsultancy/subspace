use crate::{Client, Error, pairing::MemberInvite};
use serde_json::{Value, json};
use subspace_framework::{client_test_support::Mock, core::Secret};
use uuid::Uuid;

const MEMBER: Uuid = Uuid::from_u128(1);
const DEVICE: Uuid = Uuid::from_u128(2);

fn device(revoked: bool) -> Value {
    json!({
        "id": DEVICE, "label": "My Mac", "current": false,
        "createdAt": "2026-01-01T00:00:00Z", "lastUsedAt": null,
        "revokedAt": revoked.then_some("2026-02-01T00:00:00Z"),
    })
}

#[test]
fn lists_and_revokes_the_chosen_members_device() {
    let server = Mock::new(|request| {
        if request.method == "DELETE" {
            (200, device(true).to_string())
        } else {
            (200, json!({ "items": [device(false)] }).to_string())
        }
    });
    let client = super::client(&server);
    let rows = client.paired_devices(Some(MEMBER)).unwrap();
    assert_eq!(rows[0].id, DEVICE);
    assert!(rows[0].revoked_at.is_none());
    client.revoke_paired_device(Some(MEMBER), DEVICE).unwrap();
    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[0].path,
        format!("/api/v1/members/{MEMBER}/devices")
    );
    assert_eq!(
        requests[1].path,
        format!("/api/v1/members/{MEMBER}/devices/{DEVICE}")
    );
    assert_eq!(requests[1].method, "DELETE");
}

#[test]
fn creates_one_invite_against_the_correct_member_or_self_route() {
    let code = format!("spair1.{}", "a".repeat(64));
    let server = Mock::new({
        let code = code.clone();
        move |_| {
            (
                201,
                json!({ "invite": code, "expiresAt": "2090-01-01T00:00:00Z" }).to_string(),
            )
        }
    });
    let client = Client::loopback(
        &format!("{}/api", server.base_url()),
        Some(Secret::new("fixture-jwt")),
    )
    .unwrap();
    assert_eq!(
        client.issue_device_invite(None).unwrap().code().expose(),
        code
    );
    assert_eq!(
        client
            .issue_device_invite(Some(MEMBER))
            .unwrap()
            .code()
            .expose(),
        code
    );
    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].path, "/api/v1/me/pairing/invites");
    assert_eq!(requests[1].path, "/api/v1/pairing/invites");
    assert_eq!(
        serde_json::from_str::<Value>(&requests[1].body).unwrap(),
        json!({"memberId": MEMBER})
    );
    assert!(requests.iter().all(|request| {
        request.method == "POST"
            && request
                .headers
                .contains(&("authorization".into(), "Bearer fixture-jwt".into()))
    }));
}

#[test]
fn phone_invite_requests_five_minutes_and_reads_the_redeemed_label() {
    let id = Uuid::from_u128(3);
    let server = Mock::new(move |request| match request.method.as_str() {
        "POST" => (
            201,
            json!({
                "inviteId": id,
                "invite": format!("spair1.{}", "a".repeat(64)),
                "expiresAt": "2090-01-01T00:05:00Z"
            })
            .to_string(),
        ),
        _ => (
            200,
            json!({
                "redeemedAt": "2090-01-01T00:01:00Z",
                "revokedAt": null,
                "redeemedDevice": {"id": DEVICE, "label": "Test phone"}
            })
            .to_string(),
        ),
    });
    let client = super::client(&server);
    let (invite, _) = client.issue_phone_invite(None).unwrap();
    assert_eq!(invite.invite_id, Some(id));
    assert_eq!(
        serde_json::from_str::<Value>(&server.requests()[0].body).unwrap(),
        json!({"expiresInSeconds": 300})
    );
    let status = client.own_pairing_invite(id).unwrap();
    assert_eq!(
        status
            .redeemed_device
            .and_then(|device| device.label)
            .as_deref(),
        Some("Test phone")
    );
}

#[test]
fn a_redeemed_device_without_a_label_still_reads() {
    let server = Mock::new(|_| {
        (
            200,
            json!({
                "redeemedAt": "2090-01-01T00:01:00Z",
                "revokedAt": null,
                "redeemedDevice": {"id": DEVICE, "label": null}
            })
            .to_string(),
        )
    });
    let status = super::client(&server)
        .own_pairing_invite(Uuid::from_u128(3))
        .unwrap();
    let device = status.redeemed_device.unwrap();
    assert_eq!(device.id, DEVICE);
    assert!(device.label.is_none());
}

#[test]
fn a_phone_invite_without_its_grant_keeps_its_id_for_cancelling() {
    let id = Uuid::from_u128(4);
    let server = Mock::new(move |_| {
        (
            201,
            json!({
                "inviteId": id,
                "invite": format!("spair1.{}", "a".repeat(64)),
                "expiresAt": "2090-01-01T00:05:00Z"
            })
            .to_string(),
        )
    });
    let (invite, _) = super::client(&server)
        .issue_phone_invite(Some("https://headscale.example.com"))
        .unwrap();
    assert_eq!(invite.invite_id, Some(id));
    assert!(invite.network().is_none());
    assert_eq!(
        serde_json::from_str::<Value>(&server.requests()[0].body).unwrap()["headscaleCoordinator"],
        "https://headscale.example.com"
    );
}

#[test]
fn a_fresh_invite_is_judged_by_the_api_clock() {
    let issued = |date: &'static str| {
        let server = Mock::with_headers(move |_| {
            (
                201,
                vec![("Date".into(), date.into())],
                json!({
                    "inviteId": Uuid::from_u128(3),
                    "invite": format!("spair1.{}", "a".repeat(64)),
                    "expiresAt": "2020-01-01T00:05:00Z"
                })
                .to_string(),
            )
        });
        super::client(&server)
            .issue_phone_invite(None)
            .map(|(_, time_left)| time_left)
    };
    // This device's clock is years ahead of the API's: the invite is fresh.
    let left = issued("Wed, 01 Jan 2020 00:00:00 GMT").unwrap();
    assert_eq!(left, std::time::Duration::from_secs(300));
    // By the API's own clock it has already expired.
    assert!(issued("Wed, 01 Jan 2020 00:06:00 GMT").is_err());
}

#[test]
fn cancelling_an_invite_needs_no_response_body() {
    let server = Mock::new(|_| (200, String::new()));
    let result = super::client(&server).cancel_own_pairing_invite(Uuid::from_u128(8));
    assert!(result.is_ok());
    let server = Mock::new(|_| (503, "{}".into()));
    let result = super::client(&server).cancel_own_pairing_invite(Uuid::from_u128(8));
    assert_eq!(result.err(), Some(Error::UnexpectedStatus(503)));
}

#[test]
fn cancelling_an_invite_ignores_not_found_and_conflict() {
    for status in [404, 409] {
        let server = Mock::new(move |_| (status, "{}".into()));
        let result = super::client(&server).cancel_own_pairing_invite(Uuid::from_u128(8));
        assert!(result.is_ok());
        assert_eq!(server.requests()[0].method, "DELETE");
        assert_eq!(
            server.requests()[0].path,
            "/api/v1/me/pairing/invites/00000000-0000-0000-0000-000000000008"
        );
    }
}

#[test]
fn refuses_invalid_invite_text_without_retrying() {
    let server = Mock::new(|_| {
        (
            201,
            json!({ "invite": "spair1.invalid", "expiresAt": "2090-01-01T00:00:00Z" }).to_string(),
        )
    });
    assert!(matches!(
        super::client(&server).issue_device_invite(None),
        Err(Error::InvalidResponse)
    ));
    assert_eq!(server.requests().len(), 1);
}

#[test]
fn a_new_member_invite_uses_the_admin_route() {
    const COORDINATOR: &str = "https://network.example.test";
    let server = Mock::new(|_| {
        (
            201,
            json!({
                "invite": format!("spair1.{}", "a".repeat(64)),
                "memberId": MEMBER,
                "expiresAt": "2090-01-01T00:00:00Z",
                "network": {"coordinator": COORDINATOR, "key": "fictional-device-key"}
            })
            .to_string(),
        )
    });
    let client = super::client(&server);
    let request = Uuid::new_v4();
    let result = client
        .issue_member_invite(
            request,
            "Example Member",
            Some("new@example.test"),
            Some(COORDINATOR),
        )
        .unwrap();
    let MemberInvite::Issued { invite, member_id } = result else {
        panic!("expected a new invite");
    };
    assert_eq!(member_id, MEMBER);
    assert_eq!(invite.network().unwrap().coordinator(), COORDINATOR);
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].path, "/api/v1/pairing/invites");
    assert_eq!(
        serde_json::from_str::<Value>(&requests[0].body).unwrap(),
        json!({
            "requestId": request,
            "displayName": "Example Member",
            "email": "new@example.test",
            "headscaleCoordinator": COORDINATOR
        })
    );
}

#[test]
fn a_retry_identifies_the_member_only_for_the_typed_conflict() {
    for (kind, expected) in [
        ("urn:subspace:problem:member-invite-exists", Some(MEMBER)),
        ("about:blank", None),
    ] {
        let server =
            Mock::new(move |_| (409, json!({ "type": kind, "memberId": MEMBER }).to_string()));
        let result = super::client(&server).issue_member_invite(
            Uuid::new_v4(),
            "Example Member",
            None,
            None,
        );
        match expected {
            Some(id) => {
                assert!(matches!(result, Ok(MemberInvite::AlreadyCreated(member)) if member == id))
            }
            None => assert!(matches!(result, Err(Error::UnexpectedStatus(409)))),
        }
    }
}
