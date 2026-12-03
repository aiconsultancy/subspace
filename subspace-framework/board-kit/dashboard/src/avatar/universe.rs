//! The vocabulary and visual style used for fleet roles across Spaces.

use gpui_kit::{App, Global};

/// The saved desktop fleet universe.
pub const FLEET_UNIVERSE_KEY: &str = "app.fleet-universe";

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
}
