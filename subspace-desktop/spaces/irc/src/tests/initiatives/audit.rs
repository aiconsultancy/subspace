use gpui_kit::TestAppContext;
use subspace_client_irc::Event;

use super::super::{inject, mount, settings};
use super::fleet::aurora;
use crate::fixtures::{channel, message};
use crate::hub::audit;

#[gpui_kit::test]
fn audit_mirrors_remain_readable_without_attention_for_both_names(cx: &mut TestAppContext) {
    let (_, hub, cx) = mount(cx, settings());
    let mut memberships = aurora();
    memberships[0].channels = "#aurora-audit #aurora-fleet-audit".into();
    hub.update(cx, |hub, cx| {
        hub.initiatives.catalog.clone().update(cx, |catalog, cx| {
            catalog.set_memberships_for_test(Some("fixture-user".into()), Ok(memberships), cx);
        });
    });
    let rooms = ["#aurora-audit", "#aurora-fleet-audit", "#aurora-lyra"].map(channel);
    let events = rooms
        .iter()
        .enumerate()
        .flat_map(|(index, room)| {
            let mut line = message(room, "admiral-vance", "@subspace A status update", 1);
            line.id = Some(format!("update-{index}"));
            line.highlight = true;
            [
                Event::Joined {
                    buffer: room.clone(),
                },
                Event::Line(line),
            ]
        })
        .collect();
    inject(&hub, events, cx);
    hub.read_with(cx, |hub, cx| {
        assert_eq!(audit::attention_count(hub, cx), 1);
        assert_eq!(audit::comms_unread(hub, cx), (1, true));
        let visible = hub
            .comms
            .summaries_for(|key| !audit::is_fleet_audit(hub, key, cx));
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].key.buffer, rooms[2]);
        for audit in &rooms[..2] {
            assert_eq!(hub.state.buffer(audit).unwrap().unread, 1);
        }
    });
}
