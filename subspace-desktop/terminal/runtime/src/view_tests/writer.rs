//! View-level tests for asynchronous PTY writer failures and bounded-queue
//! paste retention.

use std::io::{self, Write};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    AppContext as _, ClipboardItem, Keystroke, Modifiers, TestAppContext, WindowHandle, px, size,
};
use subspace_ghostty_config::GhosttyConfig;

use crate::command::SessionOptions;
use crate::launch::wait_flag;
use crate::typing;
use crate::view::TerminalView;
use crate::view::clipboard;
use crate::view_tests::open_session;

struct GatedWriter {
    gate: Arc<(Mutex<bool>, Condvar)>,
    entered: Arc<(Mutex<bool>, Condvar)>,
    written: Option<Arc<Mutex<Vec<u8>>>>,
}

impl Write for GatedWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        release_flag(&self.entered);
        let mut open = self.gate.0.lock().unwrap();
        while !*open {
            open = self.gate.1.wait(open).unwrap();
        }
        if let Some(written) = &self.written {
            written.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        } else {
            Err(io::Error::new(io::ErrorKind::BrokenPipe, "broken pty pipe"))
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn echo_window(cx: &mut TestAppContext) -> WindowHandle<TerminalView> {
    let options = SessionOptions {
        command: Some("/bin/cat".to_owned()),
        ..SessionOptions::default()
    };
    open_session(
        size(px(640.), px(400.)),
        &options,
        &GhosttyConfig::default(),
        cx,
    )
}

fn release_flag(flag: &(Mutex<bool>, Condvar)) {
    if let Ok(mut value) = flag.0.lock() {
        *value = true;
        flag.1.notify_all();
    }
}

fn gated_writer(
    record: bool,
) -> (
    GatedWriter,
    Arc<(Mutex<bool>, Condvar)>,
    Arc<(Mutex<bool>, Condvar)>,
    Arc<Mutex<Vec<u8>>>,
) {
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let entered = Arc::new((Mutex::new(false), Condvar::new()));
    let written = Arc::new(Mutex::new(Vec::new()));
    let sink = GatedWriter {
        gate: Arc::clone(&gate),
        entered: Arc::clone(&entered),
        written: record.then(|| Arc::clone(&written)),
    };
    (sink, gate, entered, written)
}

fn wait_until(mut check: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if check() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    false
}

fn key_a() -> Keystroke {
    Keystroke {
        modifiers: Modifiers::default(),
        key: "a".to_owned(),
        key_char: Some("a".to_owned()),
    }
}

fn install_saturated_writer(
    window: &WindowHandle<TerminalView>,
    cx: &mut TestAppContext,
) -> (Arc<(Mutex<bool>, Condvar)>, Arc<Mutex<Vec<u8>>>) {
    let (sink, gate, entered, written) = gated_writer(true);
    window
        .update(cx, |view, _, _| {
            let state = view.state();
            let mut state = state.borrow_mut();
            state
                .session
                .install_test_writer(Box::new(sink), 16)
                .unwrap();
            state.session.write(b"0123456789").unwrap();
        })
        .unwrap();
    wait_flag(&entered);
    (gate, written)
}

#[gpui_kit::test]
fn drain_surfaces_async_write_error_after_teardown_and_banner_occludes_mouse(
    cx: &mut TestAppContext,
) {
    let window = echo_window(cx);
    let (sink, gate, entered, _) = gated_writer(false);
    window
        .update(cx, |view, _, _| {
            let state = view.state();
            let mut state = state.borrow_mut();
            state
                .session
                .install_test_writer(Box::new(sink), 64)
                .unwrap();
            state.session.write(b"trigger").unwrap();
        })
        .unwrap();
    wait_flag(&entered);

    // Close pseudo-terminal BEFORE the in-flight worker I/O fails (Windows teardown order).
    window
        .update(cx, |view, _, _| {
            view.state()
                .borrow_mut()
                .session
                .close_pseudo_terminal_for_test();
        })
        .unwrap();
    release_flag(&gate);

    let mut surfaced = None;
    let mut second_error = None;
    assert!(wait_until(|| {
        let (first, second) = window
            .update(cx, |view, _, cx| {
                view.drain(cx);
                let second = view
                    .state()
                    .borrow_mut()
                    .session
                    .take_write_error()
                    .map(|error| error.to_string());
                (view.failure(), second)
            })
            .unwrap();
        if first.is_some() {
            surfaced = first;
            second_error = second;
            return true;
        }
        false
    }));
    assert!(
        surfaced
            .as_deref()
            .is_some_and(|m| m.contains("broken pty pipe"))
    );
    assert!(second_error.is_none(), "failure must be surfaced only once");
    assert_dismiss_banner_blocks_mouse_reports(&window, cx);
}

fn assert_dismiss_banner_blocks_mouse_reports(
    window: &WindowHandle<TerminalView>,
    cx: &mut TestAppContext,
) {
    let (recorder, rec_gate, _, recorded) = gated_writer(true);
    release_flag(&rec_gate);
    window
        .update(cx, |view, _, _| {
            let state = view.state();
            let mut state = state.borrow_mut();
            state.session.terminal.vt_write(b"\x1b[?1000h");
            state
                .session
                .install_test_writer(Box::new(recorder), 64)
                .unwrap();
        })
        .unwrap();
    let visible = cx
        .update_window((*window).into(), |_root, window, cx| {
            window.render_frame(cx);
            let shown = window.try_find("dismiss-terminal-failure").is_some();
            if shown {
                window.click("dismiss-terminal-failure", cx);
            }
            shown
        })
        .unwrap();
    assert!(visible, "failure banner must render");
    assert_eq!(
        window.update(cx, |view, _, _| view.failure()).unwrap(),
        None
    );
    assert!(
        recorded.lock().unwrap().is_empty(),
        "clicking dismiss on the failure banner must not send mouse events to the PTY"
    );
}

#[gpui_kit::test]
fn confirmed_paste_retains_error_isolated_and_keystroke_clears_queue_full(cx: &mut TestAppContext) {
    let window = echo_window(cx);
    let (gate, written) = install_saturated_writer(&window, cx);
    cx.write_to_clipboard(ClipboardItem::new_string("line1\nline2".to_owned()));

    let (initial_err, retained, retry_err, preserved_failure) = window
        .update(cx, |view, _, cx| {
            {
                let state = view.state();
                let mut state = state.borrow_mut();
                let prior = crate::error::input_error(state.session.program(), "prior failure");
                state.failure = Some(prior);
            }
            clipboard::paste(view, cx);
            let initial = view.pending_paste.as_ref().and_then(|p| p.error.clone());
            clipboard::send_pending(view, cx);
            let retained = view.pending_paste.as_ref().map(|p| p.text.clone());
            let retry = view.pending_paste.as_ref().and_then(|p| p.error.clone());
            (initial, retained, retry, view.failure())
        })
        .unwrap();
    assert_eq!(initial_err, None);
    assert_eq!(retained.as_deref(), Some("line1\nline2"));
    assert!(retry_err.as_deref().is_some_and(|msg| msg.contains("full")));
    assert!(
        preserved_failure
            .as_deref()
            .is_some_and(|msg| msg.contains("prior failure"))
    );

    release_flag(&gate);
    assert!(wait_until(|| {
        window
            .update(cx, |view, _, cx| {
                clipboard::send_pending(view, cx);
                view.pending_paste.is_none() && view.failure().is_none()
            })
            .unwrap()
    }));
    let expected = crate::clipboard::encode_paste("line1\nline2", false).unwrap();
    assert!(wait_until(|| written.lock().unwrap().ends_with(&expected)));

    let cleared = window
        .update(cx, |view, _, _| {
            let state = view.state();
            let mut state = state.borrow_mut();
            let err = crate::error::input_error(state.session.program(), "input queue is full");
            state.failure = Some(err);
            typing::type_keystroke(&mut state, &key_a());
            state.failure.is_none()
        })
        .unwrap();
    assert!(cleared, "successful keystroke must clear transient failure");
}

#[gpui_kit::test]
fn temporary_full_control_queue_preserves_and_retries_emulator_replies(cx: &mut TestAppContext) {
    let window = echo_window(cx);
    let (sink, gate, entered, written) = gated_writer(true);
    window
        .update(cx, |view, _, _| {
            let state = view.state();
            let mut state = state.borrow_mut();
            state
                .session
                .install_test_writer(Box::new(sink), 16)
                .unwrap();
            state
                .session
                .write_reply_checked(b"0123456789abcdefghij")
                .unwrap();
            crate::effects::restore_replies(
                &mut state.clipboard.borrow_mut(),
                b"\x1b[1;1R".to_vec(),
            );
        })
        .unwrap();
    wait_flag(&entered);

    let (failed, failure) = window
        .update(cx, |view, _, cx| {
            (clipboard::exchange(view, cx), view.failure())
        })
        .unwrap();
    assert!(!failed);
    assert_eq!(failure, None);

    release_flag(&gate);
    assert!(wait_until(|| {
        window
            .update(cx, |view, _, cx| {
                let _ = clipboard::exchange(view, cx);
            })
            .unwrap();
        written.lock().unwrap().ends_with(b"\x1b[1;1R")
    }));
}
