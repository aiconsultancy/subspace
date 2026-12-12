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

#[test]
fn search_finds_a_fleet_s_own_channel_by_its_shown_title_and_its_irc_name() {
    let state = joined([channel("#aurora-starbase"), channel("#aurora-lark")]);
    for (universe, shown) in [
        (FleetUniverse::Space, "starbase"),
        (FleetUniverse::Movies, "studio"),
        (FleetUniverse::Business, "office"),
    ] {
        let layout = super::super::layout_in(&state, &aurora(), &Default::default(), &[], universe);
        let index = super::super::search(&layout);
        for query in [shown, "aurora-starbase"] {
            let found = index.search(query, 5);
            assert_eq!(
                found.first().map(|(_, row)| row.title.as_ref()),
                Some(shown),
                "{universe:?}: {query}"
            );
        }
    }
}
