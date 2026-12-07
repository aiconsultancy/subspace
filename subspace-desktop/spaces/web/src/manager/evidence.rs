//! Offline screenshot fixture. Uses the production manager, never service calls.

use gpui_kit::{AnyView, App, AppContext as _, Window};

use super::{Manager, editor::Editor, model::SourceKind, new_input};

/// Seed an import failure without configuring accounts or acquiring a package.
pub fn import_error_fixture(
    error: String,
    directory: String,
    window: &mut Window,
    cx: &mut App,
) -> AnyView {
    cx.new(|cx| {
        let mut manager = Manager::new(window, cx, |_, _| Ok(()));
        let mut editor = Editor::new(window, cx);
        editor.id = new_input("weather-fixture", window, cx);
        editor.title = new_input("Weather fixture", window, cx);
        editor.location = new_input("test-org/weather", window, cx);
        editor.board_path = new_input(&directory, window, cx);
        editor.kind.update(cx, |state, cx| {
            state.set_selected_value(&SourceKind::Repository.label().to_owned(), window, cx);
        });
        manager.editor = Some(editor);
        manager.error = Some(error);
        manager
    })
    .into()
}

#[cfg(test)]
mod tests {
    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{AppContext as _, TestAppContext, WindowOptions};
    use subspace_framework::dashboard::prefs;

    use super::{Manager, import_error_fixture};

    #[gpui_kit::test]
    fn native_fixture_renders_production_form_and_cancel_discards_the_failure(
        cx: &mut TestAppContext,
    ) {
        cx.update(gpui_kit::init);
        let opening = cx.update(|cx| {
            prefs::init_file(None, cx);
            gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                import_error_fixture(
                    "Test-only acquisition failure.".into(),
                    "web/weather".into(),
                    window,
                    cx,
                )
                .downcast::<Manager>()
                .unwrap()
            })
        });
        let (handle, manager) = cx.foreground_executor().block_test(opening).unwrap();
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            let state = manager.read(cx);
            assert_eq!(
                state.error.as_deref(),
                Some("Test-only acquisition failure.")
            );
            assert_eq!(
                state.editor.as_ref().unwrap().board_path.read(cx).value(),
                "web/weather"
            );
            window.click("web-cancel", cx);
            assert!(manager.read(cx).error.is_none());
            assert!(manager.read(cx).editor.is_none());
        })
        .unwrap();
    }
}
