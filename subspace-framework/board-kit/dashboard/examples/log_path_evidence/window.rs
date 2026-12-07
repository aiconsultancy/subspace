//! Opens the log fixture and optionally shows the production overflow menu.

use gpui_kit::{AppContext as _, WindowBounds, WindowOptions, px, size};
use subspace_dashboard::log_view::LogView;

pub(super) fn open(width: f32, height: f32, seeded: bool, cx: &mut gpui_kit::App) {
    gpui_kit::init(cx);
    subspace_dashboard::bind_keys(cx);
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::centered(
            None,
            size(px(width), px(height)),
            cx,
        )),
        focus: false,
        show: true,
        ..Default::default()
    };
    let opened = gpui_kit::open_window(options, cx, |window, cx| {
        cx.new(|cx| LogView::new(window, cx))
    });
    cx.spawn(async move |cx| {
        let opened = opened.await;
        cx.update(|cx| {
            match opened {
                #[cfg(feature = "test-support")]
                Ok((handle, _)) if seeded => {
                    // Root is installed and initially drawn. Prime the real scene
                    // before yielding setup; native presentation remains unchanged.
                    match handle.update(cx, |_, window, cx| prime_overflow_seed(window, cx)) {
                        Ok(Ok(())) => {
                            eprintln!("seeded-overflow: production menu scene is ready")
                        }
                        failure => {
                            eprintln!("seeded-overflow failed: {failure:?}");
                            cx.quit();
                        }
                    }
                }
                Ok(_) => {
                    debug_assert!(cfg!(feature = "test-support") || !seeded);
                }
                Err(error) => {
                    eprintln!("log_path_evidence could not open its window: {error}");
                    cx.quit();
                }
            }
        });
    })
    .detach();
}

#[cfg(feature = "test-support")]
const SEED_FRAME_LIMIT: usize = 4;

#[cfg(feature = "test-support")]
pub(super) fn prime_overflow_seed(
    window: &mut gpui_kit::Window,
    cx: &mut gpui_kit::App,
) -> Result<(), &'static str> {
    let position = measured_more_position(window, cx)?;
    dispatch_seed_click(position, window, cx);
    verify_overflow_seed(window, cx)
}

#[cfg(feature = "test-support")]
fn measured_more_position(
    window: &mut gpui_kit::Window,
    cx: &mut gpui_kit::App,
) -> Result<gpui_kit::Point<gpui_kit::Pixels>, &'static str> {
    use gpui_kit::test::TestWindowExt as _;
    for _ in 0..SEED_FRAME_LIMIT {
        window.render_frame(cx);
        if let Some(trigger) = window
            .try_find("overflow-toolbar-button")
            .filter(|trigger| trigger.visible())
        {
            return Ok(trigger.bounds().center());
        }
    }
    Err("no measured More toolbar actions button")
}

#[cfg(feature = "test-support")]
fn dispatch_seed_click(
    position: gpui_kit::Point<gpui_kit::Pixels>,
    window: &mut gpui_kit::Window,
    cx: &mut gpui_kit::App,
) {
    use gpui_kit::{InputEvent as _, MouseButton, MouseDownEvent, MouseUpEvent};
    // Match GPUI's AX Click fallback inside this window only. No OS input.
    window.dispatch_event(
        MouseDownEvent {
            button: MouseButton::Left,
            position,
            modifiers: Default::default(),
            click_count: 1,
            first_mouse: false,
        }
        .to_platform_input(),
        cx,
    );
    window.dispatch_event(
        MouseUpEvent {
            button: MouseButton::Left,
            position,
            modifiers: Default::default(),
            click_count: 1,
        }
        .to_platform_input(),
        cx,
    );
    window.refresh();
}

#[cfg(feature = "test-support")]
fn verify_overflow_seed(
    window: &mut gpui_kit::Window,
    cx: &mut gpui_kit::App,
) -> Result<(), &'static str> {
    use gpui_kit::test::TestWindowExt as _;
    for _ in 0..SEED_FRAME_LIMIT {
        window.render_frame(cx);
        if window
            .try_find("popup-menu")
            .is_some_and(|menu| menu.visible())
        {
            return Ok(());
        }
    }
    Err("production menu did not open")
}
