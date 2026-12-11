//! A fleet's own channels in each fleet universe's words.

use subspace_framework::dashboard::avatar::FleetUniverse;

use super::fleets::{aurora, joined, outline, owned};
use crate::fixtures::channel;

#[test]
fn a_fleet_s_own_channels_are_named_in_the_universe_s_words() {
    let state = joined([
        channel("#aurora-audit"),
        channel("#aurora-lark"),
        channel("#aurora-command"),
        channel("#aurora-starbase"),
    ]);
    let named = |universe| {
        let layout = super::super::layout_in(&state, &aurora(), &Default::default(), &[], universe);
        outline(&layout)
    };
    assert_eq!(
        named(FleetUniverse::Movies),
        owned(&[("Aurora", &["studio", "command", "production-audit", "lark"])])
    );
    assert_eq!(
        named(FleetUniverse::Business),
        owned(&[(
            "Aurora",
            &["office", "command", "engineering-group-audit", "lark"]
        )])
    );
}
