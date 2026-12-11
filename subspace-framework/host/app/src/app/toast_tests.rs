//! A toast's action, such as Undo: its button runs the action once and
//! closes the toast.

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AppContext as _, TestAppContext};
use subspace_dashboard::{Toast, prefs};

#[gpui_kit::test]
fn a_toasts_action_runs_once_and_closes_the_toast(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    cx.update(|cx| {
        crate::theme::preview_tests::init_app(cx, root.path(), root.path().join("state.json"));
        crate::theme::initialize(cx);
        prefs::set(cx, crate::settings::CHECK_UPDATES_KEY, "0");
        cx.set_global(crate::registry::BoardFactories(Vec::new()));
    });
    let window = cx.add_window(|window, cx| super::SubspaceApp::new(Vec::new(), window, cx));
    let runs = std::rc::Rc::new(std::cell::Cell::new(0));
    let counted = runs.clone();
    let id = window
        .update(cx, |app, _, cx| {
            let toast = Toast::info("Marked 3 read.")
                .action("Undo", move |_, _| counted.set(counted.get() + 1));
            app.push_toast(toast, cx);
            app.toasts[0].id
        })
        .unwrap();
    cx.update_window(window.into(), |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find(("toast-action", id)).label(), Some("Undo"));
        window.click(("toast-action", id), cx);
    })
    .unwrap();
    assert_eq!(runs.get(), 1);
    window
        .update(cx, |app, window, _| {
            assert!(app.toasts.is_empty(), "the action closes its toast");
            window.remove_window();
        })
        .unwrap();
}
