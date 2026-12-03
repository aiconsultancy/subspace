//! The installer can supply a starting universe. A saved desktop choice wins.

use std::sync::atomic::{AtomicBool, Ordering};
use std::{fs, path::Path};

use gpui_kit::{App, Context, Window};
use subspace_dashboard::{
    avatar::{FLEET_UNIVERSE_KEY, FleetUniverse},
    prefs,
};

use super::{
    Settings,
    icon_buttons::{Draft, Preference},
};

static ENABLED: AtomicBool = AtomicBool::new(false);

/// A product calls this before launch to offer Fleet universe in Appearance.
// qual:api
pub fn enable_fleet_universe() {
    ENABLED.store(true, Ordering::Relaxed);
}

pub(crate) fn initialize_if_enabled(config: &Path, cx: &mut App) {
    if ENABLED.load(Ordering::Relaxed) {
        initialize(config, cx);
    }
}

pub(super) fn draft(
    window: &mut Window,
    cx: &mut Context<Settings>,
) -> Option<Draft<FleetUniverse>> {
    cx.has_global::<FleetUniverse>()
        .then(|| Draft::new(window, cx))
}

fn initialize(config: &Path, cx: &mut App) {
    let saved = prefs::get(cx, FLEET_UNIVERSE_KEY);
    let installer = || fs::read_to_string(config.with_file_name("fleet-universe")).ok();
    let universe = saved
        .as_deref()
        .and_then(FleetUniverse::from_key)
        .or_else(|| FleetUniverse::from_key(installer()?.trim()))
        .unwrap_or_default();
    universe.apply(cx);
}

impl Preference for FleetUniverse {
    const KEY: &'static str = FLEET_UNIVERSE_KEY;
    const WHAT: &'static str = "fleet universe";

    fn all() -> Vec<Self> {
        Self::ALL.into()
    }

    fn current(cx: &App) -> Self {
        Self::current(cx)
    }

    fn label(self) -> &'static str {
        self.label()
    }

    fn key(self) -> &'static str {
        self.key()
    }

    fn apply(self, cx: &mut App) {
        self.apply(cx);
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{AppContext as _, TestAppContext, px, size};
    use subspace_dashboard::avatar::{FLEET_UNIVERSE_KEY, FleetUniverse};
    use subspace_dashboard::prefs;

    use super::initialize;
    use crate::settings::{form::SettingsPage, preview_tests::open_settings};

    #[gpui_kit::test]
    fn installer_default_can_be_overridden_on_save_and_reloaded(cx: &mut TestAppContext) {
        let root = tempfile::tempdir().unwrap();
        let config = root.path().join("config.json");
        fs::write(root.path().join("fleet-universe"), "movies\n").unwrap();
        cx.update(|cx| initialize(&config, cx));
        let settings = open_settings(root.path(), cx);
        cx.simulate_window_resize(settings.into(), size(px(1000.), px(1400.)));
        settings
            .update(cx, |settings, window, cx| {
                assert_eq!(FleetUniverse::current(cx), FleetUniverse::Movies);
                settings.page = SettingsPage::Appearance;
                let draft = settings.fleet_universe.as_ref().unwrap();
                assert_eq!(
                    draft.choice.read(cx).selected_value().map(String::as_str),
                    Some("Movies")
                );
                draft.choice.update(cx, |choice, cx| {
                    choice.set_selected_value(&"Space".to_owned(), window, cx);
                });
                assert_eq!(FleetUniverse::current(cx), FleetUniverse::Movies);
                assert!(settings.has_unsaved_changes(cx));
                cx.notify();
            })
            .unwrap();
        cx.update_window(*settings, |_, window, cx| {
            window.render_frame(cx);
            assert!(window.within("fleet-universe").find("input").visible());
        })
        .unwrap();
        settings
            .update(cx, |settings, window, cx| {
                assert!(!settings.save(window, cx).unwrap(), "no restart");
                assert_eq!(FleetUniverse::current(cx), FleetUniverse::Space);
            })
            .unwrap();
        cx.update(|cx| {
            prefs::init_file(Some(root.path().join("state.json")), cx);
            initialize(&config, cx);
            assert_eq!(FleetUniverse::current(cx), FleetUniverse::Space);
            assert_eq!(prefs::get(cx, FLEET_UNIVERSE_KEY).as_deref(), Some("space"));
        });
    }
}
