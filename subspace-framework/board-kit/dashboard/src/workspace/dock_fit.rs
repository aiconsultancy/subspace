//! Which of a Space's docks show. The person's two choices are saved with the
//! Space's other preferences, and both docks show until they are hidden. A
//! window too narrow for the docks and the pane holds a dock back without
//! changing the choice: the inspector first, then the navigator. A dock held
//! back is not drawn at all, so the Space knows to offer what it held, such
//! as its views, somewhere else.

use gpui_kit::App;

use super::{PANE_MIN_WIDTH_PX, SpaceDock, inspector_width, navigator_position, navigator_width};
use crate::density::Density;
use crate::tokens::Tokens;
use crate::{Toast, prefs};

const SHOWN: &str = "shown";
const HIDDEN: &str = "hidden";
/// The narrowest the pane gets before a dock gives way to it.
const PANE_ROOM_PX: f32 = 440.;
/// A window width before the first render, when both choices stand.
const UNKNOWN_WIDTH: f32 = 0.;
/// What a hidden dock takes from the pane.
const NO_WIDTH: f32 = 0.;

/// Whether the navigator and the inspector show: the person's choices, or
/// what is left of them in the room there is ([`Docks::fit`]).
// qual:api - consumed by application Spaces outside this workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Docks {
    pub navigator: bool,
    pub inspector: bool,
}

impl Default for Docks {
    fn default() -> Self {
        Self {
            navigator: true,
            inspector: true,
        }
    }
}

/// The widths the docks and the pane share: what the workspace has, and each
/// dock as it is drawn.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DockRoom {
    width: f32,
    navigator: f32,
    inspector: f32,
}

impl DockRoom {
    /// The room in a window `width` wide, as it was at the Space's last
    /// render. A navigator at the top takes none of it.
    // qual:api - consumed by application Spaces outside this workspace.
    pub fn new(width: f32, cx: &App) -> Self {
        let tokens = Tokens::current(cx);
        let navigator = if navigator_position::top(cx) {
            NO_WIDTH
        } else {
            navigator_width(f32::from(tokens.navigator_width), width)
        };
        Self {
            width,
            navigator,
            inspector: inspector_width(f32::from(tokens.inspector_width), width),
        }
    }

    /// The room beside a panel that takes `width` first.
    // qual:api - consumed by application Spaces outside this workspace.
    pub fn beside(mut self, width: f32) -> Self {
        self.width -= width;
        self
    }
}

impl Docks {
    /// The choices saved for the Space `space`, such as "issues".
    // qual:api - consumed by application Spaces outside this workspace.
    pub fn saved(space: &str, cx: &App) -> Self {
        let choice = |dock| shown(prefs::get(cx, &key(space, dock)).as_deref());
        Self {
            navigator: choice(SpaceDock::Navigator),
            inspector: choice(SpaceDock::Inspector),
        }
    }

    fn shows(self, dock: SpaceDock) -> bool {
        match dock {
            SpaceDock::Navigator => self.navigator,
            SpaceDock::Inspector => self.inspector,
        }
    }

    /// The docks that show: the chosen ones, while the pane keeps its room.
    /// The inspector gives way first, then the navigator; without
    /// `has_inspector` there is none to make room for. Before the first render the
    /// width is unknown and the choices stand.
    // qual:api - consumed by application Spaces outside this workspace.
    pub fn fit(self, has_inspector: bool, room: DockRoom) -> Self {
        let chosen = Self {
            inspector: self.inspector && has_inspector,
            ..self
        };
        if room.width <= UNKNOWN_WIDTH {
            return chosen;
        }
        // Let the workspace shrink a widened dock before hiding it. A saved
        // larger width must not close the same dock while its handle is
        // dragged.
        let defaults = Density::default();
        let navigator = if chosen.navigator {
            room.navigator.min(defaults.get("--nav-w"))
        } else {
            NO_WIDTH
        };
        let beside_navigator = room.width - navigator;
        let inspector = chosen.inspector
            && beside_navigator - room.inspector.min(defaults.get("--inspector-w")) >= PANE_ROOM_PX;
        Self {
            navigator: chosen.navigator && (inspector || beside_navigator >= PANE_ROOM_PX),
            inspector,
        }
    }

    /// The pane's width beside these docks.
    // qual:api - consumed by application Spaces outside this workspace.
    pub fn pane_width(self, room: DockRoom) -> f32 {
        let taken = |shown, width| if shown { width } else { NO_WIDTH };
        let docks = taken(self.navigator, room.navigator) + taken(self.inspector, room.inspector);
        let least = PANE_MIN_WIDTH_PX.min(room.width).max(NO_WIDTH);
        (room.width - docks).max(least)
    }

    /// Uses a dock's switch: the dock that shows is hidden, the hidden one is
    /// chosen, and the choice is saved for `space`. `shown` is what shows now.
    /// A dock that is chosen already, and held back by the window's width,
    /// changes nothing and comes back as the words that say so.
    // qual:api - consumed by application Spaces outside this workspace.
    pub fn switch(
        &mut self,
        space: &str,
        dock: SpaceDock,
        shown: Self,
        cx: &mut App,
    ) -> Result<(), Toast> {
        let Some(docks) = self.toggled(shown, dock) else {
            return Err(Toast::info(held_back(dock)));
        };
        *self = docks;
        prefs::set(cx, &key(space, dock), saved_value(docks.shows(dock)));
        Ok(())
    }

    /// The choices after a dock's switch is used, or `None` when only the
    /// window's width holds the dock back.
    fn toggled(self, shown: Self, dock: SpaceDock) -> Option<Self> {
        if self.shows(dock) && !shown.shows(dock) {
            return None;
        }
        let show = !shown.shows(dock);
        Some(match dock {
            SpaceDock::Navigator => Self {
                navigator: show,
                ..self
            },
            SpaceDock::Inspector => Self {
                inspector: show,
                ..self
            },
        })
    }
}

/// The preference a Space keeps a dock's choice in.
fn key(space: &str, dock: SpaceDock) -> String {
    let dock = match dock {
        SpaceDock::Navigator => "navigator",
        SpaceDock::Inspector => "inspector",
    };
    format!("{space}.{dock}")
}

/// A dock shows unless its saved value hides it, so a first run and an
/// unknown value both show it.
fn shown(saved: Option<&str>) -> bool {
    saved != Some(HIDDEN)
}

/// The value saved for a dock that shows, or is hidden.
fn saved_value(shown: bool) -> &'static str {
    if shown { SHOWN } else { HIDDEN }
}

/// The words a toast gives when the window holds the dock back.
fn held_back(dock: SpaceDock) -> &'static str {
    match dock {
        SpaceDock::Navigator => "The window is too narrow to show the navigator.",
        SpaceDock::Inspector => "The window is too narrow to show the inspector.",
    }
}

#[cfg(test)]
#[path = "dock_fit_tests.rs"]
mod tests;
