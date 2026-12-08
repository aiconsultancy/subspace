use serde_json::json;
use subspace_framework::client_test_support::Mock;

use crate::memberships::{MembershipError, Role, Scope};

#[test]
fn member_writes_use_the_scope_and_the_version_seen_by_the_user() {
    let mock = Mock::new(|request| match request.method.as_str() {
        "PUT" => (200, "{}".into()),
        "DELETE" => (409, "{}".into()),
        _ => (404, "{}".into()),
    });
    let client = super::client(&mock);
    client
        .change_membership(
            Scope::Initiative,
            ("initiative-1", "person-1"),
            Some(Role::Viewer),
            7,
        )
        .unwrap();
    assert!(matches!(
        client.change_membership(Scope::Project, ("project-1", "person-1"), None, 12),
        Err(MembershipError::Conflict)
    ));
    let requests = mock.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[0].path,
        "/api/v1/initiatives/initiative-1/members/person-1"
    );
    let body: serde_json::Value = serde_json::from_str(&requests[0].body).unwrap();
    assert_eq!(body, json!({"role":"viewer","version":7}));
    assert_eq!(
        requests[1].path,
        "/api/v1/projects/project-1/members/person-1?version=12"
    );
}

#[test]
fn an_initiative_roster_restarts_if_its_cursor_belongs_to_an_old_version() {
    let reads = std::sync::atomic::AtomicUsize::new(0);
    let mock = Mock::new(move |request| {
        let read = reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        assert!(
            request
                .path
                .starts_with("/api/v1/initiatives/initiative-1/members?limit=100")
        );
        match read {
            0 => (
                200,
                json!({"ownerId":"owner-1","version":4,"items":[],"nextCursor":"old"}).to_string(),
            ),
            1 => {
                assert!(request.path.ends_with("&cursor=old"));
                (400, "{}".into())
            }
            2 => (
                200,
                json!({"ownerId":"owner-2","version":5,"items":[],"nextCursor":"new"}).to_string(),
            ),
            _ => {
                assert!(request.path.ends_with("&cursor=new"));
                (200, json!({"ownerId":"owner-2","version":5,"items":[{"userId":"person-1","displayName":"Ada Fixture","role":"contributor"}],"nextCursor":null}).to_string())
            }
        }
    });
    let roster = super::client(&mock)
        .membership_roster(Scope::Initiative, "initiative-1")
        .unwrap();
    assert_eq!(roster.owner_id.as_deref(), Some("owner-2"));
    assert_eq!(roster.version, 5);
    assert_eq!(roster.members[0].role, Role::Contributor);
    assert_eq!(mock.requests().len(), 4);
}
