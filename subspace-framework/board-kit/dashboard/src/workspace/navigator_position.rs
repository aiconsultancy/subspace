//! Where navigators sit: in a column on the leading side, or in a strip above
//! the Space's panes. A saved choice (Settings › Layout) wins; without one,
//! the navigator sits at the side. The choice applies to every Space.
//!
//! At the top, the navigator is flattened into one row of toggleable lozenge
//! buttons, in the order its rows draw: section labels show as quiet
//! captions between them, indented and parent rows become lozenges like any
//! other, and header actions and the footer sit at the strip's trailing
//! edge. The title does not show.
//!
//! The setter is public only because Settings lives in another crate; a
//! Space must leave the choice to the person.

use gpui_kit::App;

use crate::prefs;

/// The saved choice: `"top"` or `"side"`.
const KEY: &str = "layout.navigator-position";

/// Whether navigators sit in a strip above the panes.
pub fn top(cx: &App) -> bool {
    decide(prefs::get(cx, KEY).as_deref())
}

/// Records the person's choice in the preferences. Reserved for Settings
/// Save, which calls it inside its state file write.
#[doc(hidden)]
pub fn set_top(top: bool, cx: &mut App) {
    prefs::set(cx, KEY, if top { "top" } else { "side" });
}

/// A saved `"top"` puts navigators at the top; anything else, or no choice,
/// keeps them at the side.
fn decide(saved: Option<&str>) -> bool {
    saved == Some("top")
}

#[cfg(test)]
mod tests {
    use super::decide;

    #[test]
    fn the_side_is_the_default_and_a_saved_top_wins() {
        assert!(!decide(None));
        assert!(!decide(Some("side")));
        assert!(!decide(Some("other")));
        assert!(decide(Some("top")));
    }
}
