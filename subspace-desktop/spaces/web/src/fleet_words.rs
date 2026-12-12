//! The words the fleet services' toolbars use, in the fleet universe the
//! person chose: a fleet, its ships and their crew by the universe's nouns.

use subspace_framework::dashboard::avatar::FleetUniverse;

/// The fleet menu's label: *Fleet: aurora*, *Production: aurora*.
#[cfg(any(test, target_os = "macos", all(windows, feature = "agentsview")))]
pub(crate) fn fleet_named(universe: FleetUniverse, name: &str) -> String {
    format!("{}: {name}", universe.fleet().one)
}

/// The OpenCode ship menu's label: *Ship: Lark*, *Team: Lark*.
#[cfg(any(test, target_os = "macos"))]
pub(crate) fn ship_named(universe: FleetUniverse, name: &str) -> String {
    format!("{}: {name}", universe.ship().one)
}

/// The palette command that switches a service to another fleet.
#[cfg(any(test, target_os = "macos", all(windows, feature = "agentsview")))]
pub(crate) fn switch_to(universe: FleetUniverse, service: Option<&str>, name: &str) -> String {
    let fleet = universe.fleet().one_lower;
    match service {
        Some(service) => format!("Switch {service} to {fleet} {name}"),
        None => format!("Switch to {fleet} {name}"),
    }
}

/// The pairing menu's copy item: a link for every ship listed.
#[cfg(any(test, target_os = "macos"))]
pub(crate) fn copy_links(universe: FleetUniverse, ships: usize) -> String {
    let ship = universe.ship();
    match ships {
        1 => format!("Copy link for one {}", ship.one_lower),
        count => format!("Copy link for {count} {}", ship.many_lower),
    }
}

/// A ship in the pairing menu, with how many crew it has.
#[cfg(any(test, target_os = "macos"))]
pub(crate) fn with_crew(universe: FleetUniverse, ship: &str, crew: usize) -> String {
    match crew {
        0 => ship.to_owned(),
        count => format!("{ship} · {count} {}", universe.crew().counted(count)),
    }
}

/// The crew menu's label and its accessible name for `ship`.
#[cfg(any(test, target_os = "macos"))]
pub(crate) fn crew_menu(universe: FleetUniverse, ship: &str, crew: usize) -> (String, String) {
    let words = universe.crew().many;
    (format!("{words} ({crew})"), format!("{words} on {ship}"))
}

/// Why a fleet service's pane is empty: no OpenCode ships, or no fleet
/// that offers the service.
pub(crate) fn no_service(universe: FleetUniverse, opencode: bool) -> String {
    if opencode {
        format!("No OpenCode {} are configured.", universe.ship().many_lower)
    } else {
        let fleet = universe.fleet().one_lower;
        format!("Select an initiative whose {fleet} offers this service.")
    }
}

/// AgentsView's setup title and its API key note, naming the fleet.
#[cfg(any(test, all(feature = "agentsview", any(target_os = "macos", windows))))]
pub(crate) fn agentsview_setup(universe: FleetUniverse) -> (String, String) {
    let fleet = universe.fleet().one_lower;
    (
        format!("Connect to your {fleet}"),
        format!("Your {fleet} requires a valid API key. Set it in Settings to open AgentsView."),
    )
}

/// Fleet Console's Settings note when the selected initiative supplies its
/// connection, naming the Settings page as the sidebar does.
pub(crate) fn managed_connection(universe: FleetUniverse) -> String {
    let fleet = universe.fleet();
    format!(
        "The selected initiative provides the {} connection. See Settings › {}.",
        fleet.one_lower, fleet.many
    )
}

/// Why a paired page has nothing to show: no session from the fleet.
#[cfg(any(test, target_os = "macos"))]
pub(crate) fn session_unavailable(universe: FleetUniverse) -> String {
    format!(
        "The paired {} session is unavailable.",
        universe.fleet().one_lower
    )
}

/// AgentsView's page gave no answer in time.
#[cfg(any(test, all(feature = "agentsview", any(target_os = "macos", windows))))]
pub(crate) fn no_answer(universe: FleetUniverse) -> String {
    format!(
        "The server did not answer. Check the address and your connection to the {}.",
        universe.fleet().one_lower
    )
}

/// The fleet's private network turned this device away.
#[cfg(any(test, all(feature = "agentsview", any(target_os = "macos", windows))))]
pub(crate) fn refused(universe: FleetUniverse) -> String {
    let fleet = universe.fleet().one_lower;
    format!("The {fleet} refused this connection. Check your device’s {fleet} access.")
}

#[cfg(test)]
mod tests {
    use super::{
        agentsview_setup, copy_links, crew_menu, fleet_named, managed_connection, no_answer,
        no_service, refused, session_unavailable, ship_named, switch_to, with_crew,
    };
    use subspace_framework::dashboard::avatar::FleetUniverse;

    #[test]
    fn space_keeps_its_fleet_ship_and_crew() {
        let space = FleetUniverse::Space;
        assert_eq!(fleet_named(space, "aurora"), "Fleet: aurora");
        assert_eq!(ship_named(space, "Lark"), "Ship: Lark");
        assert_eq!(
            switch_to(space, Some("OpenCode"), "aurora"),
            "Switch OpenCode to fleet aurora"
        );
        assert_eq!(copy_links(space, 1), "Copy link for one ship");
        assert_eq!(with_crew(space, "Lark", 3), "Lark · 3 crew");
        assert_eq!(with_crew(space, "Lark", 0), "Lark");
        assert_eq!(no_service(space, true), "No OpenCode ships are configured.");
        assert_eq!(agentsview_setup(space).0, "Connect to your fleet");
        assert_eq!(
            managed_connection(space),
            "The selected initiative provides the fleet connection. See Settings › Fleets."
        );
        assert_eq!(
            session_unavailable(space),
            "The paired fleet session is unavailable."
        );
        assert!(no_answer(space).ends_with("your connection to the fleet."));
        assert_eq!(
            refused(space),
            "The fleet refused this connection. Check your device’s fleet access."
        );
    }

    #[test]
    fn movies_names_productions_sets_and_runners() {
        let movies = FleetUniverse::Movies;
        assert_eq!(fleet_named(movies, "aurora"), "Production: aurora");
        assert_eq!(ship_named(movies, "Lark"), "Set: Lark");
        assert_eq!(
            switch_to(movies, None, "aurora"),
            "Switch to production aurora"
        );
        assert_eq!(copy_links(movies, 2), "Copy link for 2 sets");
        assert_eq!(with_crew(movies, "Lark", 1), "Lark · 1 runner");
        assert_eq!(
            crew_menu(movies, "Lark", 2),
            ("Runners (2)".to_owned(), "Runners on Lark".to_owned())
        );
        assert!(
            agentsview_setup(movies)
                .1
                .starts_with("Your production requires")
        );
        assert_eq!(
            managed_connection(movies),
            "The selected initiative provides the production connection. See Settings › Productions."
        );
        assert_eq!(
            session_unavailable(movies),
            "The paired production session is unavailable."
        );
        assert!(no_answer(movies).ends_with("your connection to the production."));
        assert_eq!(
            refused(movies),
            "The production refused this connection. Check your device’s production access."
        );
    }

    #[test]
    fn business_names_engineering_groups_teams_and_engineers() {
        let business = FleetUniverse::Business;
        assert_eq!(fleet_named(business, "aurora"), "Engineering group: aurora");
        assert_eq!(ship_named(business, "Lark"), "Team: Lark");
        assert_eq!(with_crew(business, "Lark", 4), "Lark · 4 engineers");
        assert_eq!(
            no_service(business, false),
            "Select an initiative whose engineering group offers this service."
        );
        assert_eq!(
            managed_connection(business),
            "The selected initiative provides the engineering group connection. See Settings › Engineering groups."
        );
        assert_eq!(
            session_unavailable(business),
            "The paired engineering group session is unavailable."
        );
        assert!(no_answer(business).ends_with("your connection to the engineering group."));
        assert_eq!(
            refused(business),
            "The engineering group refused this connection. Check your device’s engineering group access."
        );
    }
}
