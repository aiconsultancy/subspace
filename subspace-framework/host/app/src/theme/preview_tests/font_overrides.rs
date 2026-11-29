use gpui_kit::TestAppContext;
use subspace_core::state::State;
use subspace_dashboard::density::{self, Density};
use subspace_dashboard::prefs;

use super::{GROUP_HEADING_LIST, assert_saved_fonts, group_heading_list_theme, init_app};
use crate::theme::{
    self, FONT_PREF, FontChoices, THEME_PREF, initialize, preview_selection, save_selection,
};

#[gpui_kit::test]
fn an_active_group_heading_list_is_not_offered_to_the_shared_font_roles(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    let themes = root.path().join("themes");
    std::fs::create_dir_all(&themes).unwrap();
    std::fs::write(
        themes.join("Group List Base.json"),
        group_heading_list_theme("Group List Base"),
    )
    .unwrap();
    cx.update(|cx| {
        init_app(cx, root.path(), root.path().join("state.json"));
        prefs::set(cx, THEME_PREF, "Group List Base");
        initialize(cx);
        assert_eq!(theme::selected_theme(cx), "Group List Base");
        let choices = theme::font_choices(cx);
        assert!(
            !choices.iter().any(|choice| choice == GROUP_HEADING_LIST),
            "a group-heading list is not a heading, body or code choice: {choices:?}"
        );
    });
}

#[gpui_kit::test]
fn font_only_preview_keeps_the_live_density(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    cx.update(|cx| {
        init_app(cx, root.path(), root.path().join("state.json"));
        initialize(cx);
        cx.global_mut::<Density>().set("--row-h", 41.0);
        preview_selection(&theme::selected_theme(cx), &FontChoices::default(), cx).unwrap();
        assert_eq!(cx.global::<Density>().get("--row-h"), 41.0);
        assert!(prefs::get(cx, density::STATE_KEY).is_none());
    });
}

#[gpui_kit::test]
fn an_old_saved_family_with_a_comma_remains_selectable(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    cx.update(|cx| {
        init_app(cx, root.path(), root.path().join("state.json"));
        prefs::set(cx, FONT_PREF, "Example, Serif");
        initialize(cx);
        assert!(
            theme::font_choices(cx)
                .iter()
                .any(|choice| choice == "Example, Serif"),
            "a saved single family is kept even when its name has a comma"
        );
    });
}

#[gpui_kit::test]
fn missing_saved_fonts_remain_selectable_and_report_each_fallback(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    cx.update(|cx| {
        init_app(cx, root.path(), root.path().join("state.json"));
        prefs::set(cx, FONT_PREF, "Unavailable family");
        initialize(cx);
        let choices = theme::selected_fonts(cx);
        assert!(theme::font_choices(cx).contains(&choices.body));
        let warnings = preview_selection(&theme::selected_theme(cx), &choices, cx).unwrap();
        assert_eq!(warnings.len(), 3);
        assert!(warnings.iter().any(|warning| warning.contains("Body text")));
        save_selection(&theme::selected_theme(cx), &choices, cx).unwrap();
        let state = State::load(&root.path().join("state.json"));
        assert_saved_fonts(&state, &choices);
        assert!(state.get(FONT_PREF).is_none());
    });
}
