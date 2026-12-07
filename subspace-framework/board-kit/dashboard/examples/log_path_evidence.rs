//! Production LogView with synthetic records and an isolated configured writer.
//! Run `cargo run -p subspace-dashboard --example log_path_evidence -- wide`
//! or use `narrow` for the responsive toolbar. `no-writer` skips file logging.
//! With `--features test-support`, `seeded-overflow` opens the real menu after layout.
//! The same source works on origin/main: it does not call the new path API.

use subspace_core::log::{self, Config, Level, Logger};

// Native window dimensions are physical geometry, not component spacing.
const WIDE: f32 = 1440.;
const NARROW: f32 = 380.;
const HEIGHT: f32 = 420.;
#[path = "log_path_evidence/window.rs"]
mod window;

fn validate_seed_support(requested: bool) -> Result<(), String> {
    if requested && !cfg!(feature = "test-support") {
        Err("seeded-overflow requires --features test-support".into())
    } else {
        Ok(())
    }
}

fn seed(directory: &std::path::Path, writer: bool) -> Result<(), String> {
    if writer {
        log::init(Config::new(
            directory.to_owned(),
            "fixture-product",
            Level::Info,
        ))?;
    }
    let logger = Logger::new("fixture");
    logger.info("Synthetic app started");
    logger.info("Synthetic connection ready");
    logger.warn("Synthetic retry scheduled");
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let arguments = std::env::args().skip(1).collect::<Vec<_>>();
    let seeded = arguments.iter().any(|arg| arg == "seeded-overflow");
    validate_seed_support(seeded)?;
    let width = if arguments.iter().any(|arg| arg == "narrow") {
        NARROW
    } else {
        WIDE
    };
    let fixture = tempfile::Builder::new()
        .prefix("subspace-log-path-fixture-")
        .tempdir()?;
    seed(
        fixture.path(),
        !arguments.iter().any(|arg| arg == "no-writer"),
    )?;
    gpui_kit::application()
        .with_assets(gpui_kit::assets::Assets)
        .run(move |cx| {
            window::open(width, HEIGHT, seeded, cx);
        });
    // Keep the isolated writer directory alive for the entire native app run.
    drop(fixture);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::validate_seed_support;

    #[test]
    fn existing_arguments_do_not_require_test_support() {
        assert!(validate_seed_support(false).is_ok());
    }

    #[test]
    fn seeded_argument_requires_explicit_test_support() {
        assert_eq!(
            validate_seed_support(true).is_ok(),
            cfg!(feature = "test-support")
        );
    }

    #[cfg(feature = "test-support")]
    #[gpui_kit::test]
    fn synchronous_seed_opens_the_real_production_overflow(cx: &mut gpui_kit::TestAppContext) {
        use super::{HEIGHT, NARROW, window::prime_overflow_seed};
        use gpui_kit::test::TestWindowExt as _;
        use gpui_kit::{AppContext as _, VisualTestContext, WindowBounds, WindowOptions, px, size};
        use subspace_dashboard::log_view::LogView;

        cx.update(gpui_kit::init);
        let opening = cx.update(|cx| {
            gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(gpui_kit::Bounds::new(
                        Default::default(),
                        size(px(NARROW), px(HEIGHT)),
                    ))),
                    ..Default::default()
                },
                cx,
                |window, cx| cx.new(|cx| LogView::new(window, cx)),
            )
        });
        let (handle, _) = cx.foreground_executor().block_test(opening).unwrap();
        let cx = &mut VisualTestContext::from_window(handle, cx);
        cx.update(|window, cx| {
            assert_eq!(prime_overflow_seed(window, cx), Ok(()));
            assert!(window.find("popup-menu").visible());
            let menu = window.within("popup-menu");
            for label in ["Copy", "Open log folder"] {
                assert!((0usize..32).any(|ix| {
                    menu.try_find(ix)
                        .is_some_and(|item| item.visible() && item.label() == Some(label))
                }));
            }
        });
    }
}
