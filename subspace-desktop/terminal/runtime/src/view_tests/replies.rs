//! View-level tests for non-deadlocking control-reply retries and reply-buffer caps.

use std::time::{Duration, Instant};

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AppContext as _, TestAppContext, WindowHandle, px, size};
use subspace_ghostty_config::{GhosttyConfig, ThemeValues};

use crate::command::SessionOptions;
use crate::environment::SystemProbe;
use crate::grid::SessionSize;
use crate::launch::{LaunchProbes, wait_flag};
use crate::pointer::Pointer;
use crate::snapshot::FrameReader;
use crate::state::TerminalState;
use crate::style::TerminalStyle;
use crate::view::TerminalView;
use crate::view::clipboard;
use crate::view_tests::screen;
use crate::view_tests::writer::{
    echo_window, gated_writer, install_writer, release_flag, wait_until,
};

fn open_probed_session(command: &str, cx: &mut TestAppContext) -> WindowHandle<TerminalView> {
    let options = SessionOptions {
        command: Some(command.to_owned()),
        ..SessionOptions::default()
    };
    let style = cx.update(|cx| {
        gpui_kit::init(cx);
        let (style, warnings) =
            TerminalStyle::resolve(&GhosttyConfig::default(), &ThemeValues::default(), cx);
        assert!(warnings.is_empty(), "{warnings:?}");
        style
    });
    let probes = LaunchProbes {
        output_capacity: 2,
        ..LaunchProbes::default()
    };
    let session =
        crate::Session::start_with_probes(&options, SessionSize::default(), &SystemProbe, probes)
            .expect("probed session should start");
    let state = TerminalState::new(session, FrameReader::new().expect("a frame reader"), style)
        .expect("the render state should start");
    let pointer = Pointer::new().expect("the pointer should start");
    let window = cx.open_window(size(px(640.), px(400.)), move |_window, cx| {
        TerminalView::new(state, pointer, cx)
    });
    cx.update_window(window.into(), |_root, window, cx| window.render_frame(cx))
        .expect("the window should draw");
    window
}

fn wait_for_screen(
    window: &WindowHandle<TerminalView>,
    cx: &mut TestAppContext,
    needle: &str,
) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let mut drained_any = false;
        while window
            .update(cx, |view, _, cx| {
                let drained = view.state().borrow_mut().drain_with_clipboard(|| None);
                let _ = clipboard::exchange(view, cx);
                drained
            })
            .unwrap()
        {
            drained_any = true;
            if Instant::now() >= deadline {
                break;
            }
        }
        if drained_any {
            cx.update_window((*window).into(), |_root, window, cx| {
                window.render_frame(cx)
            })
            .unwrap();
            if window
                .update(cx, |view, _, _| screen(view).contains(needle))
                .unwrap()
            {
                return true;
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    false
}

#[gpui_kit::test]
fn pending_control_replies_keep_draining_output_and_flush(cx: &mut TestAppContext) {
    // Emit ~65 KiB of lines into a 2-slot output channel so the producer fills
    // both the bounded channel and PTY output buffer and cannot reach its final
    // marker unless the view keeps draining while a control reply waits.
    let window = open_probed_session(
        "/bin/sh -c 'awk \"BEGIN{for(i=0;i<512;i++) printf \\\"%0127d\\\\n\\\", i}\"; printf \"OUTPUT_UNDER_REPLY_BACKPRESSURE\\n\"; sleep 5'",
        cx,
    );
    let (sink, gate, entered, written) = gated_writer(true);
    install_writer(&window, cx, sink, 16, None);
    window
        .update(cx, |view, _, _| {
            let state = view.state();
            let mut state = state.borrow_mut();
            state
                .session
                .write_reply_checked(b"0123456789abcdefghij")
                .unwrap();
            assert!(!crate::effects::restore_replies(
                &mut state.clipboard.borrow_mut(),
                b"\x1b[1;1R".to_vec(),
            ));
        })
        .unwrap();
    wait_flag(&entered);

    let reached = wait_for_screen(&window, cx, "OUTPUT_UNDER_REPLY_BACKPRESSURE");
    let shown = window.update(cx, |view, _, _| screen(view)).unwrap();
    assert!(reached, "marker never reached screen:\n{shown}");
    let pending_len = window
        .update(cx, |view, _, _| {
            crate::effects::pending_reply_len(&view.state().borrow().clipboard.borrow())
        })
        .unwrap();
    assert_eq!(pending_len, b"\x1b[1;1R".len());

    release_flag(&gate);
    assert!(wait_until(|| {
        window.update(cx, |view, _, cx| view.drain(cx)).unwrap();
        written.lock().unwrap().ends_with(b"\x1b[1;1R")
    }));
}

#[gpui_kit::test]
fn control_reply_overflow_preserves_accepted_replies_and_surfaces_error(cx: &mut TestAppContext) {
    let window = echo_window(cx);
    let (sink, gate, entered, written) = gated_writer(true);
    install_writer(&window, cx, sink, 16, None);
    let (overflow_failed, overflow_len, failure_msg) = window
        .update(cx, |view, _, cx| {
            {
                let state = view.state();
                let mut state = state.borrow_mut();
                state
                    .session
                    .write_reply_checked(b"0123456789abcdefghij")
                    .unwrap();
                crate::effects::set_reply_cap(&mut state.clipboard.borrow_mut(), 16);
                assert!(!crate::effects::restore_replies(
                    &mut state.clipboard.borrow_mut(),
                    b"\x1b[1;1R".to_vec(),
                ));
                for _ in 0..8 {
                    state.session.terminal.vt_write(b"\x1b[6n");
                }
            }
            let failed = clipboard::exchange(view, cx);
            let len = crate::effects::pending_reply_len(&view.state().borrow().clipboard.borrow());
            (failed, len, view.failure())
        })
        .unwrap();
    wait_flag(&entered);
    assert!(overflow_failed && overflow_len > 0 && overflow_len <= 16);
    assert!(
        failure_msg
            .as_deref()
            .is_some_and(|m| m.contains("overflow")),
        "expected reply overflow failure banner, got {failure_msg:?}"
    );
    release_flag(&gate);
    assert!(wait_until(|| {
        window.update(cx, |view, _, cx| view.drain(cx)).unwrap();
        written.lock().unwrap().ends_with(b"\x1b[1;1R")
    }));
}

#[gpui_kit::test]
fn real_pty_child_drains_large_output_and_receives_dsr_reply(cx: &mut TestAppContext) {
    // Child floods ~65 KiB through a 2-slot output channel (blocking until the
    // view drains), emits DSR (ESC[6n), reads back the terminal's reply from
    // its own stdin until 'R', and prints DSR_ROUNDTRIP_OK.
    let window = open_probed_session(
        "/bin/sh -c 'stty -echo -icanon min 1 time 0; awk \"BEGIN{for(i=0;i<512;i++) printf \\\"%0127d\\\\n\\\", i}\"; printf \"\\033[6n\"; while ch=$(dd bs=1 count=1 2>/dev/null); do [ \"$ch\" = \"R\" ] && { printf \"\\nDSR_ROUNDTRIP_OK\\n\"; break; }; done'",
        cx,
    );
    let reached = wait_for_screen(&window, cx, "DSR_ROUNDTRIP_OK");
    let shown = window.update(cx, |view, _, _| screen(view)).unwrap();
    assert!(
        reached,
        "DSR round-trip marker never reached screen:\n{shown}"
    );
}
