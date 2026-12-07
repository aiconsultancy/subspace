//! A start-up failure a person can see. An app that cannot start, because a
//! setting it reads before the shell is wrong, opens one small window
//! saying what is wrong and where, with Quit, instead of only writing to a
//! terminal that someone who opened it from the Finder, the Dock or the
//! Start menu never sees.

use std::process::ExitCode;

use gpui_kit::component::v_flex;
use gpui_kit::{
    App, AppContext as _, Context, Entity, FontWeight, InteractiveElement as _, IntoElement,
    ParentElement as _, Pixels, Render, SharedString, Size, StatefulInteractiveElement as _,
    Styled as _, TestSupportExt as _, TitlebarOptions, Window, WindowBounds, WindowOptions, div,
    px, size,
};
use subspace_dashboard::Tokens;
use subspace_dashboard::action::{Intent, dialog_button};
use subspace_dashboard::dialog;
use subspace_dashboard::{links, rich::plain_text};
use subspace_lucide::IconName;

const WIDTH: f32 = 620.;
const HEIGHT: f32 = 380.;

/// Writes `title` and `detail` to standard error and shows them in a window
/// titled `app_name` until the person quits or closes it. Returns the
/// failure exit code where the event loop returns (Linux and Windows); on
/// macOS quitting ends the process from inside the loop, with exit code 0.
// qual:api - a product calls it when its own start-up checks fail.
pub fn report_startup_failure(app_name: &str, title: &str, detail: &str) -> ExitCode {
    eprintln!("{title}\n{detail}");
    let title = SharedString::from(title.to_owned());
    let detail = SharedString::from(detail.to_owned());
    open_startup_window(app_name, size(px(WIDTH), px(HEIGHT)), move |_, cx| {
        cx.new(|_| StartupFailure::new(title, detail))
    })
}

/// Opens a standalone window before the workspace starts.
/// The caller owns the content and any continuation it offers.
// qual:allow(test_quality, untested) reason: "The product capture launches this native event loop; shell tests run its content in a test window."
pub fn open_startup_window<V: Render>(
    app_name: &str,
    size: Size<Pixels>,
    view: impl FnOnce(&mut Window, &mut App) -> Entity<V> + 'static,
) -> ExitCode {
    let name = SharedString::from(app_name.to_owned());
    gpui_kit::application().run(move |cx| {
        gpui_kit::init(cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::centered(None, size, cx)),
            titlebar: Some(TitlebarOptions {
                title: Some(name.clone()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let opening = gpui_kit::open_window(options, cx, move |window, cx| {
            let view = view(window, cx);
            cx.new(|cx| gpui_kit::base::Root::new(view, window, cx))
        });
        // Closing the only window quits too, rather than leaving a process
        // with no window in the Dock.
        cx.on_window_closed(|cx, _| cx.quit()).detach();
        cx.spawn(async move |cx| {
            let opened = opening.await;
            cx.update(|cx| match opened {
                #[cfg(feature = "capture")]
                Ok(_) if std::env::var_os("SUBSPACE_CAPTURE_STARTUP_FAILURE").is_some() => {
                    crate::capture::start(cx);
                }
                Ok(_) => cx.activate(true),
                Err(_) => cx.quit(),
            });
        })
        .detach();
    });
    ExitCode::FAILURE
}

/// The window's one view: what failed, the detail, and Quit.
pub(crate) struct StartupFailure {
    title: SharedString,
    detail: SharedString,
}

impl StartupFailure {
    pub(crate) fn new(title: SharedString, detail: SharedString) -> Self {
        Self { title, detail }
    }
}

impl Render for StartupFailure {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let detail = self.detail.clone();
        v_flex()
            .id("startup-failure")
            .test_support()
            .size_full()
            .p_6()
            .gap_3()
            .bg(tokens.bg)
            .text_color(tokens.fg)
            .child(
                div()
                    .text_size(tokens.heading_font)
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(tokens.fg_strong)
                    .child(self.title.clone()),
            )
            .child(
                div()
                    .id("startup-failure-body")
                    .flex_1()
                    .overflow_y_scroll()
                    .child(plain_text("startup-failure-detail", &self.detail)),
            )
            .child(
                dialog::footer()
                    .child(
                        dialog_button(
                            "startup-failure-copy",
                            Intent::Neutral,
                            Some(IconName::Copy),
                            "Copy details",
                        )
                        .on_click(move |_, _, cx| links::copy(&*detail, cx)),
                    )
                    .child(
                        dialog_button(
                            "startup-failure-quit",
                            Intent::Primary,
                            Some(IconName::LogOut),
                            "Quit",
                        )
                        .on_click(|_, _, cx| cx.quit()),
                    ),
            )
    }
}

#[cfg(test)]
mod tests {
    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{AppContext as _, TestAppContext};

    use super::StartupFailure;

    #[gpui_kit::test]
    fn the_failure_offers_quit_and_copies_the_exact_diagnostic(cx: &mut TestAppContext) {
        const DETAIL: &str = "connection.json: api_url must be HTTPS.";
        cx.update(gpui_kit::init);
        let window = cx
            .add_window(|_, _| StartupFailure::new("Subspace cannot start".into(), DETAIL.into()));
        cx.update_window(window.into(), |_, window, cx| {
            window.render_frame(cx);
            assert!(window.try_find("startup-failure").is_some());
            assert_eq!(
                window.find("startup-failure-copy").label(),
                Some("Copy details")
            );
            assert_eq!(window.find("startup-failure-quit").label(), Some("Quit"));
            window.click("startup-failure-copy", cx);
        })
        .unwrap();
        let copied = cx.update(|cx| cx.read_from_clipboard().and_then(|item| item.text()));
        assert_eq!(copied.as_deref(), Some(DETAIL));
    }
}
