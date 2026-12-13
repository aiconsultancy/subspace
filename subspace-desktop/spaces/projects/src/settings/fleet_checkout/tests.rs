use subspace_api_client::projects::ProjectRepository;

use super::*;

#[test]
fn refresh_preserves_only_unsaved_edits_to_still_linked_repositories() {
    let repositories = |version, items: &[(&str, bool)]| ProjectRepositories {
        version,
        supports_fleet_checkout: true,
        items: items
            .iter()
            .map(|(repository, enabled)| ProjectRepository {
                repository: (*repository).to_owned(),
                fleet_checkout_enabled: *enabled,
            })
            .collect(),
    };
    let mut checkout = FleetCheckout::default();
    checkout.apply(repositories(
        1,
        &[
            ("example/first", false),
            ("example/removed", false),
            ("example/remote", false),
        ],
    ));
    checkout.draft[0] = true;
    checkout.draft[1] = true;
    checkout.refresh_failed = true;

    checkout.apply(repositories(
        2,
        &[
            ("example/remote", true),
            ("example/new", false),
            ("example/first", false),
        ],
    ));

    assert_eq!(checkout.draft, [true, false, true]);
    assert_eq!(checkout.result.as_ref().unwrap().version, 2);
    assert!(!checkout.refresh_failed);
}

#[test]
fn checkout_is_named_for_the_universe_s_fleet() {
    let space = CheckoutWords::new(FleetUniverse::Space);
    assert_eq!(space.tab, "Fleet checkout");
    assert_eq!(
        space.enable("example/app"),
        "Enable fleet checkout for example/app"
    );
    let movies = CheckoutWords::new(FleetUniverse::Movies);
    assert_eq!(movies.tab, "Production checkout");
    assert_eq!(movies.save, "Save production checkout");
    let business = CheckoutWords::new(FleetUniverse::Business);
    assert_eq!(business.tab, "Engineering group checkout");
    assert!(
        business
            .note
            .contains("the project's initiative engineering group.")
    );
}
