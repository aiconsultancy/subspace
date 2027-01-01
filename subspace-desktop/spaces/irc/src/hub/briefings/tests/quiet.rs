//! Lines that repeat what a status already says do not alert anyone.
use gpui_kit::TestAppContext;

use super::{board::show_statuses, fixture};
use crate::hub::briefings::Scope;

#[gpui_kit::test]
fn managed_copies_stay_quiet_during_incomplete_coverage(cx: &mut TestAppContext) {
    use crate::{
        fixtures::{channel, message},
        tests::initiatives::fleet::{ship, signed},
    };
    use subspace_client_irc::{DECISION_QUESTION_TAG, PROGRESS_TAG};
    let (_board, hub, cx) = ship(cx);
    let room = channel("#aurora-lark");
    hub.read_with(cx, |hub, _| assert_eq!(hub.visible.as_ref(), Some(&room)));
    show_statuses(&hub, vec![fixture(Some("s-lark"))], cx);
    hub.update(cx, |hub, cx| {
        assert!(hub.visible.is_none());
        let mut line = signed(message(&room, "aurora-lark", "A decision", 7));
        line.client_tags
            .insert(DECISION_QUESTION_TAG.into(), "D-00002-DEMO".into());
        assert!(hub.silent_line(&line, cx));
        line.client_tags
            .insert(DECISION_QUESTION_TAG.into(), "D-00001-DEMO".into());
        assert!(hub.silent_line(&line, cx));
        let snapshot = fixture(Some("s-lark"));
        let update = |s| [("aurora".into(), Ok(vec![s]))].into();
        let mut unknown = snapshot.clone();
        unknown.freshness = "unknown".into();
        hub.briefings.apply(update(unknown));
        assert!(hub.silent_line(&line, cx));
        let mut unavailable = snapshot.clone();
        unavailable.current.as_mut().unwrap().phase = "unavailable".into();
        hub.briefings.apply(update(unavailable));
        assert!(hub.silent_line(&line, cx));
        hub.briefings.apply(update(snapshot.clone()));
        hub.briefings
            .apply([("aurora".into(), Err(subspace_api_client::Error::Network))].into());
        assert!(hub.silent_line(&line, cx));
        hub.briefings.apply(update(snapshot));
        assert!(hub.silent_line(&line, cx));
        line.highlight = true;
        assert!(hub.silent_line(&line, cx));
        line.client_tags.clear();
        line.client_tags
            .insert(PROGRESS_TAG.into(), "working".into());
        assert!(hub.silent_line(&line, cx));
        line.highlight = false;
        line.reply_to = Some("message".into());
        assert!(hub.silent_line(&line, cx));
        hub.briefings
            .apply([("aurora".into(), Ok(Vec::new()))].into());
        assert!(!hub.silent_line(&line, cx));
        cx.notify();
    });
    cx.run_until_parked();
    hub.read_with(cx, |hub, _| assert_eq!(hub.visible.as_ref(), Some(&room)));
}

#[gpui_kit::test]
fn command_progress_follows_fleet_activation(cx: &mut TestAppContext) {
    use crate::{
        fixtures::{channel, message},
        tests::initiatives::fleet::{ship, signed},
    };
    use subspace_client_irc::PROGRESS_TAG;
    let (_board, hub, cx) = ship(cx);
    let room = channel("#aurora-command");
    let progress = |nick| {
        let mut line = signed(message(&room, nick, "Work changed", 8));
        line.client_tags
            .insert(PROGRESS_TAG.into(), "working".into());
        line
    };
    let captain = progress("aurora-lark");
    let admiral = progress("aurora-admiral");
    hub.update(cx, |hub, cx| {
        hub.briefings.scope = Scope::read(hub, cx);
        let mut lark = fixture(Some("s-lark"));
        let mut base = fixture(None);
        let update = |items| [("aurora".into(), Ok(items))].into();
        hub.briefings.apply(update(vec![base.clone()]));
        assert!(hub.silent_line(&admiral, cx));
        assert!(hub.silent_line(&captain, cx));

        lark.freshness = "unverified".into();
        hub.briefings
            .apply(update(vec![base.clone(), lark.clone()]));
        assert!(hub.silent_line(&captain, cx));

        lark.freshness = "current".into();
        base.enabled = false;
        hub.briefings.apply(update(vec![base, lark]));
        assert!(hub.silent_line(&captain, cx));
        assert!(hub.silent_line(&admiral, cx));
    });
}
