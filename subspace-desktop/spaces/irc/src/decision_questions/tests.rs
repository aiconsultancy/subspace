use serde_json::json;
use subspace_client_irc::{DECISION_QUESTION_TAG, Line};

use super::Source;
use crate::fleet::{Roster, tests::aurora};

#[test]
fn only_an_authenticated_captain_can_open_a_decision_card() {
    let fleet = aurora();
    let roster = Roster::new([&fleet]);
    let mut line: Line = serde_json::from_value(json!({
        "buffer": {"network": "fixture", "target": {"Channel": "#aurora-lyra"}},
        "id": "message-id", "time": "2026-01-01T10:00:00Z",
        "kind": "Privmsg", "from": "aurora-lyra", "account": "aurora-lyra",
        "text": "Decision requested: D-00003-SUB",
        "highlight": false, "own": false
    }))
    .unwrap();
    assert_eq!(
        Source::from_line(&line, &roster).unwrap().decision,
        "D-00003-SUB"
    );
    line.client_tags
        .insert(DECISION_QUESTION_TAG.into(), "D-00003-SUB".into());
    line.account = None;
    assert!(Source::from_line(&line, &roster).is_none());
    line.account = Some("different-account".into());
    assert!(Source::from_line(&line, &roster).is_none());
    line.from = Some("aurora-admiral".into());
    line.account = line.from.clone();
    assert!(Source::from_line(&line, &roster).is_none());
}
