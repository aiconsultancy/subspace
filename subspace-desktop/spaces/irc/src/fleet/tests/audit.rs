use serde_json::json;
use subspace_api_client::model::MemberInitiative;

use super::Roster;

#[test]
fn a_legacy_audit_name_does_not_hide_a_collision_between_recorded_roles() {
    let initiative: MemberInitiative = serde_json::from_value(json!({
        "id": "nav", "name": "Navigation", "channels": "#aurora-fleet-audit",
        "fleet": {
            "id": "aurora", "slug": "aurora", "name": "Aurora",
            "commandChannel": "#aurora-fleet-audit",
            "agents": [{
                "userId": "captain", "name": "Lark", "ircNick": "aurora-lark",
                "rank": "captain", "available": true, "shipChannel": "#aurora-fleet-audit"
            }]
        }
    }))
    .unwrap();
    let roster = Roster::for_initiatives(&[&initiative]);
    let place = &roster.fleets()[0];
    assert!(
        roster
            .navigator_kind(place, "#aurora-fleet-audit")
            .is_none()
    );
}
