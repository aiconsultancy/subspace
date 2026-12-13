//! The initiative page's words for fleets, in the fleet universe the person
//! chose.

use subspace_framework::dashboard::avatar::FleetUniverse;

/// The heading over an initiative's fleets.
pub(super) fn assigned(universe: FleetUniverse) -> String {
    format!("Assigned {}", universe.fleet().many_lower)
}

/// The button that saves the fleets picked.
pub(super) fn save(universe: FleetUniverse) -> String {
    format!("Save {}", universe.fleet().many_lower)
}

/// An initiative with no fleet of its own nor inherited.
pub(super) fn none_assigned(universe: FleetUniverse) -> String {
    format!("No {} assigned", universe.fleet().many_lower)
}

/// Why another fleet cannot be picked: the API's limit of `most`.
pub(super) fn too_many(universe: FleetUniverse, most: usize) -> String {
    format!(
        "An initiative can have up to {most} directly assigned {}.",
        universe.fleet().many_lower
    )
}

/// An assigned fleet the catalogue does not list.
pub(super) fn unavailable(universe: FleetUniverse) -> String {
    format!("Unavailable {}", universe.fleet().one_lower)
}

#[cfg(test)]
mod tests {
    use super::{assigned, none_assigned, save, too_many, unavailable};
    use subspace_framework::dashboard::avatar::FleetUniverse;

    #[test]
    fn each_universe_names_the_initiative_s_fleets() {
        assert_eq!(assigned(FleetUniverse::Space), "Assigned fleets");
        assert_eq!(save(FleetUniverse::Space), "Save fleets");
        assert_eq!(assigned(FleetUniverse::Movies), "Assigned productions");
        assert_eq!(
            none_assigned(FleetUniverse::Movies),
            "No productions assigned"
        );
        assert_eq!(save(FleetUniverse::Business), "Save engineering groups");
        assert_eq!(
            too_many(FleetUniverse::Business, 100),
            "An initiative can have up to 100 directly assigned engineering groups."
        );
        assert_eq!(unavailable(FleetUniverse::Space), "Unavailable fleet");
        assert_eq!(unavailable(FleetUniverse::Movies), "Unavailable production");
        assert_eq!(
            unavailable(FleetUniverse::Business),
            "Unavailable engineering group"
        );
    }
}
