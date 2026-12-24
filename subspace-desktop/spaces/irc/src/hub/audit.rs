//! Fleet audit is readable in Channels and stays out of attention indicators.

use gpui_kit::App;
use subspace_client_irc::{BufferKey, Target};

use crate::fleet::ChannelKind;

use super::Hub;

pub(crate) fn is_fleet_audit(hub: &Hub, key: &BufferKey, cx: &App) -> bool {
    let Target::Channel(channel) = &key.target else {
        return false;
    };
    let roster = hub.roster(&key.network, cx);
    let kind = roster.channel(channel).or_else(|| {
        roster
            .fleets()
            .iter()
            .find_map(|place| roster.navigator_kind(place, channel))
    });
    kind == Some(&ChannelKind::Audit)
}

pub(crate) fn attention_count(hub: &Hub, cx: &App) -> usize {
    let direct = hub
        .state
        .attention_count_for(|key| !is_fleet_audit(hub, key, cx) && !hub.quiet(key, cx));
    direct
        + hub
            .attention_rows(cx, true)
            .iter()
            .map(|row| row.unread())
            .sum::<usize>()
        + hub.request_count(cx)
}

pub(crate) fn comms_unread(hub: &Hub, cx: &App) -> (usize, bool) {
    let (n, at) = hub
        .attention_rows(cx, false)
        .iter()
        .fold((0, false), |(n, at), r| {
            (n + r.unread(), at || r.unread_mention())
        });
    (n + hub.request_count(cx), at)
}
