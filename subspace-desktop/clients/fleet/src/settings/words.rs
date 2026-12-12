//! The Fleets page's words in the fleet universe the person chose: its
//! fleets and their ships by the universe's nouns. Fleet API and Stargate
//! are product names and keep theirs.

use subspace_framework::dashboard::avatar::FleetUniverse;

/// The page's introduction: with Headscale (`private`), or with tokens
/// pasted by hand.
pub(super) fn introduction(universe: FleetUniverse, private: bool) -> String {
    let fleet = universe.fleet();
    let (many, many_lower, one) = (fleet.many, fleet.many_lower, fleet.one_lower);
    if private {
        return format!(
            "{many} come from your initiatives. Your enrolled device connects to their services over Headscale."
        );
    }
    format!(
        "{many} come from your initiatives in the Subspace API, which records each {one}'s Fleet API address. Paste each {one}'s token once: Subspace keeps it on this computer, in the system keychain, and sends it only to the address it was saved for. Every Space that shows {many_lower}, including Fleet Console, uses it. Saving or clearing a token applies at once; Settings' Save and Cancel do not undo it."
    )
}

/// Why the page lists none: with account access only, or none assigned.
pub(super) fn none_listed(universe: FleetUniverse, account_only: bool) -> String {
    let fleet = universe.fleet();
    if account_only {
        format!(
            "{} appear here when your account has access to one.",
            fleet.many
        )
    } else {
        format!(
            "Your initiatives have no {} assigned yet.",
            fleet.many_lower
        )
    }
}

/// A fleet whose token the account cannot recover.
pub(super) fn account_unavailable(universe: FleetUniverse) -> String {
    format!(
        "Account access is unavailable for this {}.",
        universe.fleet().one_lower
    )
}

/// A test connection that worked: the fleet's name, its ships and the
/// Stargate version.
pub(super) fn connected(
    universe: FleetUniverse,
    name: &str,
    ships: usize,
    version: &str,
) -> String {
    let ship = universe.ship().counted(ships);
    format!("Connected to “{name}”: {ships} {ship}, Stargate {version}.")
}

#[cfg(test)]
mod tests {
    use super::{account_unavailable, connected, introduction, none_listed};
    use subspace_framework::dashboard::avatar::FleetUniverse;

    #[test]
    fn space_keeps_its_fleets_and_ships() {
        let space = FleetUniverse::Space;
        assert!(introduction(space, false).starts_with("Fleets come from your initiatives"));
        assert!(introduction(space, false).contains("each fleet's Fleet API address"));
        assert_eq!(
            none_listed(space, false),
            "Your initiatives have no fleets assigned yet."
        );
        assert_eq!(
            connected(space, "aurora", 1, "1.2.0"),
            "Connected to “aurora”: 1 ship, Stargate 1.2.0."
        );
    }

    #[test]
    fn movies_names_productions_and_sets() {
        let movies = FleetUniverse::Movies;
        assert!(introduction(movies, true).starts_with("Productions come from your initiatives"));
        assert_eq!(
            account_unavailable(movies),
            "Account access is unavailable for this production."
        );
        assert_eq!(
            connected(movies, "aurora", 3, "1.2.0"),
            "Connected to “aurora”: 3 sets, Stargate 1.2.0."
        );
    }

    #[test]
    fn business_names_engineering_groups_and_teams() {
        let business = FleetUniverse::Business;
        assert_eq!(
            none_listed(business, true),
            "Engineering groups appear here when your account has access to one."
        );
        assert!(
            introduction(business, false).contains("Every Space that shows engineering groups")
        );
        assert_eq!(
            connected(business, "aurora", 2, "1.2.0"),
            "Connected to “aurora”: 2 teams, Stargate 1.2.0."
        );
    }
}
