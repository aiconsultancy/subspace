//! Production web-board import form with synthetic offline error data.

use std::path::PathBuf;

use gpui_kit::component::{ActiveTheme as _, v_flex};
use gpui_kit::{
    AnyView, AppContext as _, Context, IntoElement, ParentElement as _, Render, Styled as _,
    Window, WindowBounds, WindowOptions, px, size,
};
use subspace_framework::dashboard::prefs;
use subspace_web_board::manager::import_error_fixture;

struct Evidence(AnyView);

// Physical native window geometry, not component spacing.
const WIDTH: f32 = 1000.;
const HEIGHT: f32 = 1100.;

impl Render for Evidence {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        v_flex()
            .size_full()
            .p_4()
            .gap_4()
            .bg(cx.theme().background)
            .text_color(cx.theme().foreground)
            .child("Web boards · offline import fixture")
            .child(self.0.clone())
    }
}

fn main() -> Result<(), String> {
    let (error, directory) =
        arguments(std::env::args().skip(1).collect(), std::env::var_os("HOME"))?;
    gpui_kit::application()
        .with_assets(gpui_kit::assets::Assets)
        .run(move |cx| {
            gpui_kit::init(cx);
            prefs::init_file(None, cx);
            cx.set_app_identity("org.subspace.import-evidence", "Import fixture");
            let options = WindowOptions {
                focus: false,
                inactive_frame_interval: None,
                window_bounds: Some(WindowBounds::centered(
                    None,
                    size(px(WIDTH), px(HEIGHT)),
                    cx,
                )),
                ..Default::default()
            };
            let opening = gpui_kit::open_window(options, cx, |window, cx| {
                let view = import_error_fixture(error, directory, window, cx);
                cx.new(|_| Evidence(view))
            });
            cx.spawn(async move |cx| {
                if let Err(error) = opening.await {
                    eprintln!("Cannot open the offline import fixture: {error}");
                    cx.update(|cx| cx.quit());
                }
            })
            .detach();
        });
    Ok(())
}

fn arguments(
    values: Vec<String>,
    home: Option<std::ffi::OsString>,
) -> Result<(String, String), String> {
    let [directory, message_file, board_directory] = values.as_slice() else {
        return Err("Pass <isolated-root> <fixture-error-file> <board-directory>.".into());
    };
    let root = PathBuf::from(directory);
    let message = PathBuf::from(message_file);
    if !root.is_absolute()
        || !message.starts_with(&root)
        || home.as_deref() != Some(root.join("home").as_os_str())
    {
        return Err("Launch in an isolated fixture HOME with fixture-owned error data.".into());
    }
    let error = std::fs::read_to_string(message).map_err(|_| "Cannot read fixture error text.")?;
    Ok((error, board_directory.clone()))
}

#[cfg(test)]
mod tests {
    use super::arguments;

    #[test]
    fn native_fixture_requires_isolated_home_and_owned_message_data() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("error.txt");
        std::fs::write(&path, "Test-only acquisition failure.").unwrap();
        let values = vec![
            root.path().to_string_lossy().into_owned(),
            path.to_string_lossy().into_owned(),
            "web/weather".into(),
        ];
        let home = root.path().join("home").into_os_string();
        assert_eq!(
            arguments(values.clone(), Some(home)).unwrap(),
            (
                "Test-only acquisition failure.".into(),
                "web/weather".into()
            )
        );
        assert!(arguments(values, None).is_err());
        assert!(arguments(Vec::new(), None).is_err());
        assert!(
            arguments(
                vec![
                    "relative".into(),
                    "relative/error.txt".into(),
                    String::new()
                ],
                Some("relative/home".into()),
            )
            .is_err()
        );
    }
}
