//! Persisted navigator and inspector visibility for Session Flow.

use gpui_kit::App;
use subspace_framework::dashboard::prefs;
use subspace_framework::dashboard::workspace::{SpaceDock, SpaceDocks};

const NAVIGATOR_KEY: &str = "session-flow.navigator";
const INSPECTOR_KEY: &str = "session-flow.inspector";
const SIDEBAR_SUMMARY_KEY: &str = "session-flow.sidebar-summary";
const SHOWN: &str = "shown";
const HIDDEN: &str = "hidden";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Docks {
    pub navigator: bool,
    pub inspector: bool,
    pub sidebar_summary: bool,
}

impl Default for Docks {
    fn default() -> Self {
        Self {
            navigator: true,
            inspector: true,
            sidebar_summary: true,
        }
    }
}

impl Docks {
    pub(crate) fn load(cx: &App) -> Self {
        Self {
            navigator: shown(prefs::get(cx, NAVIGATOR_KEY).as_deref()),
            inspector: shown(prefs::get(cx, INSPECTOR_KEY).as_deref()),
            sidebar_summary: shown(prefs::get(cx, SIDEBAR_SUMMARY_KEY).as_deref()),
        }
    }

    pub(crate) fn set_inspector(&mut self, visible: bool, cx: &mut App) {
        self.inspector = visible;
        prefs::set(cx, INSPECTOR_KEY, saved_value(self.inspector));
    }

    pub(crate) fn set_sidebar_summary(&mut self, visible: bool, cx: &mut App) {
        self.sidebar_summary = visible;
        prefs::set(cx, SIDEBAR_SUMMARY_KEY, saved_value(self.sidebar_summary));
    }

    pub(crate) fn toggle_sidebar_summary(&mut self, cx: &mut App) {
        self.set_sidebar_summary(!self.sidebar_summary, cx);
    }

    pub(crate) fn toggle(&mut self, dock: SpaceDock, cx: &mut App) {
        match dock {
            SpaceDock::Navigator => {
                self.navigator = !self.navigator;
                prefs::set(cx, NAVIGATOR_KEY, saved_value(self.navigator));
            }
            SpaceDock::Inspector => {
                self.inspector = !self.inspector;
                prefs::set(cx, INSPECTOR_KEY, saved_value(self.inspector));
            }
        }
    }

    pub(crate) fn space_docks(self) -> SpaceDocks {
        SpaceDocks::both(self.navigator, self.inspector)
    }
}

fn shown(saved: Option<&str>) -> bool {
    saved != Some(HIDDEN)
}

fn saved_value(visible: bool) -> &'static str {
    if visible { SHOWN } else { HIDDEN }
}
