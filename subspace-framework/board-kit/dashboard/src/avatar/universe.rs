//! The vocabulary and visual style used for fleet roles across Spaces.

use gpui_kit::{App, Global};
use subspace_lucide::IconName;

/// The saved desktop fleet universe.
pub const FLEET_UNIVERSE_KEY: &str = "app.fleet-universe";

/// A noun in a universe's vocabulary, in the four forms the interface uses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Noun {
    /// One, starting a label or sentence: *Engineering group*.
    pub one: &'static str,
    /// One, inside a sentence: *engineering group*.
    pub one_lower: &'static str,
    /// Several, starting a label or sentence: *Engineering groups*.
    pub many: &'static str,
    /// Several, inside a sentence: *engineering groups*.
    pub many_lower: &'static str,
}

impl Noun {
    const fn new(
        one: &'static str,
        one_lower: &'static str,
        many: &'static str,
        many_lower: &'static str,
    ) -> Self {
        Self {
            one,
            one_lower,
            many,
            many_lower,
        }
    }

    /// The form inside a sentence after a count: *1 runner*, *3 runners*.
    // qual:api — Spaces name fleets, ships and crew with it.
    pub const fn counted(self, count: usize) -> &'static str {
        if count == 1 {
            self.one_lower
        } else {
            self.many_lower
        }
    }
}

/// The nouns one universe gives a fleet and its parts. Each noun is one
/// line, so renaming a universe's word is a one-line change here. Fleet
/// Console keeps the same words in `web-spaces/fleet-console/src/universe.js`.
struct Nouns {
    /// The Stargate VM and everything it runs.
    fleet: Noun,
    /// A captain's channel and crew.
    ship: Noun,
    /// A member of a ship's crew; its plural also names the whole crew.
    crew: Noun,
    /// The fleet's shared channel, a name in every form.
    starbase: &'static str,
}

const SPACE: Nouns = Nouns {
    fleet: Noun::new("Fleet", "fleet", "Fleets", "fleets"),
    ship: Noun::new("Ship", "ship", "Ships", "ships"),
    crew: Noun::new("Crew member", "crew member", "Crew", "crew"),
    starbase: "Starbase",
};

const MOVIES: Nouns = Nouns {
    fleet: Noun::new("Production", "production", "Productions", "productions"),
    ship: Noun::new("Set", "set", "Sets", "sets"),
    crew: Noun::new("Runner", "runner", "Runners", "runners"),
    starbase: "Studio",
};

const BUSINESS: Nouns = Nouns {
    fleet: Noun::new(
        "Engineering group",
        "engineering group",
        "Engineering groups",
        "engineering groups",
    ),
    ship: Noun::new("Team", "team", "Teams", "teams"),
    crew: Noun::new("Engineer", "engineer", "Engineers", "engineers"),
    starbase: "Office",
};

/// A desktop presentation choice for the same fleet and agents.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum FleetUniverse {
    #[default]
    Space,
    Movies,
    Business,
}

impl Global for FleetUniverse {}

impl FleetUniverse {
    pub const ALL: [Self; 3] = [Self::Space, Self::Movies, Self::Business];

    pub fn current(cx: &App) -> Self {
        cx.try_global::<Self>().copied().unwrap_or_default()
    }

    pub fn apply(self, cx: &mut App) {
        cx.set_global(self);
        cx.refresh_windows();
    }

    pub const fn word(
        self,
        space: &'static str,
        movies: &'static str,
        business: &'static str,
    ) -> &'static str {
        match self {
            Self::Space => space,
            Self::Movies => movies,
            Self::Business => business,
        }
    }

    pub const fn key(self) -> &'static str {
        self.word("space", "movies", "business")
    }

    pub const fn label(self) -> &'static str {
        self.word("Space", "Movies", "Business")
    }

    pub fn from_key(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|universe| universe.key() == key)
    }

    const fn nouns(self) -> &'static Nouns {
        match self {
            Self::Space => &SPACE,
            Self::Movies => &MOVIES,
            Self::Business => &BUSINESS,
        }
    }

    /// The word for a fleet: *Fleet*, *Production* or *Engineering group*.
    // qual:api — Spaces name fleets, ships and crew with it.
    pub const fn fleet(self) -> Noun {
        self.nouns().fleet
    }

    /// The word for a ship: *Ship*, *Set* or *Team*.
    // qual:api — Spaces name fleets, ships and crew with it.
    pub const fn ship(self) -> Noun {
        self.nouns().ship
    }

    /// The word for a crew member: *Crew member*, *Runner* or *Engineer*.
    /// Its plural names a ship's whole crew: *Crew*, *Runners*, *Engineers*.
    pub const fn crew(self) -> Noun {
        self.nouns().crew
    }

    /// The name of a fleet's shared channel: *Starbase*, *Studio* or *Office*.
    // qual:api — Spaces name fleets, ships and crew with it.
    pub const fn starbase(self) -> &'static str {
        self.nouns().starbase
    }

    /// The glyph beside a fleet's name: a ship, a film strip as on a
    /// production's channel, or a briefcase.
    // qual:api — Spaces name fleets, ships and crew with it.
    pub const fn fleet_glyph(self) -> IconName {
        match self {
            Self::Space => IconName::Ship,
            Self::Movies => IconName::Film,
            Self::Business => IconName::Briefcase,
        }
    }

    /// The glyph beside a ship's name: a ship, or the glyph of the role
    /// that leads a set or a team, as on their channels.
    // qual:api — Spaces name fleets, ships and crew with it.
    pub const fn ship_glyph(self) -> IconName {
        match self {
            Self::Space => IconName::Ship,
            Self::Movies => IconName::Star,
            Self::Business => IconName::Network,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::FleetUniverse;
    use subspace_lucide::IconName;

    #[test]
    fn each_universe_names_a_fleet_its_ships_and_their_crew() {
        let words = |universe: FleetUniverse| {
            (
                universe.fleet().one,
                universe.ship().many_lower,
                universe.crew().many,
                universe.starbase(),
            )
        };
        assert_eq!(
            words(FleetUniverse::Space),
            ("Fleet", "ships", "Crew", "Starbase")
        );
        assert_eq!(
            words(FleetUniverse::Movies),
            ("Production", "sets", "Runners", "Studio")
        );
        assert_eq!(
            words(FleetUniverse::Business),
            ("Engineering group", "teams", "Engineers", "Office")
        );
    }

    #[test]
    fn a_counted_noun_agrees_with_its_count() {
        let runner = FleetUniverse::Movies.crew();
        assert_eq!(runner.counted(1), "runner");
        assert_eq!(runner.counted(0), "runners");
        assert_eq!(FleetUniverse::Space.crew().counted(1), "crew member");
        assert_eq!(FleetUniverse::Space.crew().counted(3), "crew");
        assert_eq!(
            FleetUniverse::Business.fleet().counted(2),
            "engineering groups"
        );
    }

    #[test]
    fn fleets_and_ships_take_the_universe_s_glyphs() {
        assert_eq!(FleetUniverse::Space.fleet_glyph(), IconName::Ship);
        assert_eq!(FleetUniverse::Movies.fleet_glyph(), IconName::Film);
        assert_eq!(FleetUniverse::Business.ship_glyph(), IconName::Network);
    }
}
