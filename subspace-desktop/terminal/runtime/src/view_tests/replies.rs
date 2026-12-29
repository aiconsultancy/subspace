//! View-level tests for non-deadlocking control-reply retries and reply-buffer caps.

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AppContext as _, TestAppContext, px, size};
use subspace_ghostty_config::GhosttyConfig;

use crate::command::SessionOptions;
use crate::launch::wait_flag;
use crate::view::clipboard;
use crate::view_tests::writer::{
    echo_window, gated_writer, install_writer, release_flag, wait_until,
};
use crate::view_tests::{open_session, screen};

#[gpui_kit::test]
fn pending_control_replies_keep_draining_output_and_flush(cx: &mut TestAppContext) {
    let options = SessionOptions {
        command: Some("/bin/sh -c 'printf \"OUTPUT_UNDER_REPLY_BACKPRESSURE\\n\"; sleep 5'".into()),
        ..SessionOptions::default()
    };
    let window = open_session(
        size(px(640.), px(400.)),
        &options,
        &GhosttyConfig::default(),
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
            let overflow = crate::effects::restore_replies(
                &mut state.clipboard.borrow_mut(),
                b"\x1b[1;1R".to_vec(),
            );
            assert!(!overflow);
        })
        .unwrap();
    wait_flag(&entered);

    // Verify the child's actual output marker lands on screen while the control
    // reply is still waiting for writer headroom (breaking the output/reply cycle).
    assert!(wait_until(|| {
        let saw_marker = window
            .update(cx, |view, _, cx| {
                let _ = view.state().borrow_mut().drain_with_clipboard(|| None);
                let _ = clipboard::exchange(view, cx);
                screen(view).contains("OUTPUT_UNDER_REPLY_BACKPRESSURE")
            })
            .unwrap();
        cx.update_window(window.into(), |_root, window, cx| window.render_frame(cx))
            .unwrap();
        saw_marker
    }));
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
