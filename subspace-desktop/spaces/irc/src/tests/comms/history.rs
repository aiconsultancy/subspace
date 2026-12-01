use gpui_kit::TestAppContext;
use subspace_client_irc::Event;

use super::{inject, mount, settings};
use crate::fixtures::{channel, message};

#[gpui_kit::test]
fn an_older_reply_loaded_later_does_not_appear_in_comms(cx: &mut TestAppContext) {
    let (_, hub, cx) = mount(cx, settings());
    let room = channel("#example-ship");
    let mut root = message(&room, "mira", "Plan", 1);
    root.id = Some("plan".into());
    let mut own = message(&room, "subspace", "I will check", 3);
    own.id = Some("mine".into());
    own.reply_to = root.id.clone();
    own.own = true;
    inject(&hub, vec![Event::Line(root), Event::Line(own)], cx);

    let mut older = message(&room, "mira", "Earlier note", 2);
    older.id = Some("older".into());
    older.reply_to = Some("plan".into());
    inject(
        &hub,
        vec![Event::Around {
            buffer: room,
            lines: vec![older],
        }],
        cx,
    );
    hub.read_with(cx, |hub, _| assert!(hub.comms.summaries().is_empty()));
}
