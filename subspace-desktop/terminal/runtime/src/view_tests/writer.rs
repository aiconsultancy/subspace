//! View-level tests for asynchronous PTY writer failures and bounded-queue
//! paste retention.

use std::io::{self, Write};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AppContext as _, ClipboardItem, TestAppContext, WindowHandle, px, size};
use subspace_ghostty_config::GhosttyConfig;

use crate::command::SessionOptions;
use crate::view::TerminalView;
use crate::view::clipboard;
use crate::view_tests::open_session;

struct FailingWriter;

impl Write for FailingWriter {
    fn write(&mut self, _buf: &[u8]) -> io::Result<usize> {
        Err(io::Error::new(io::ErrorKind::BrokenPipe, "broken pty pipe"))
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct BlockingWriter {
    gate: Arc<(Mutex<bool>, Condvar)>,
    entered: Arc<(Mutex<bool>, Condvar)>,
    written: Arc<Mutex<Vec<u8>>>,
}

impl Write for BlockingWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if let Ok(mut started) = self.entered.0.lock() {
            *started = true;
            self.entered.1.notify_all();
        }
        let mut open = self.gate.0.lock().unwrap();
        while !*open {
            open = self.gate.1.wait(open).unwrap();
        }
        self.written.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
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

fn wait_until_flag(flag: &(Mutex<bool>, Condvar)) {
    let mut started = flag.0.lock().unwrap();
    while !*started {
        started = flag.1.wait(started).unwrap();
    }
}

fn retry_pending_until_sent(window: &WindowHandle<TerminalView>, cx: &mut TestAppContext) -> bool {
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        let done = window
            .update(cx, |view, _window, cx| {
                clipboard::send_pending(view, cx);
                view.pending_paste.is_none() && view.failure().is_none()
            })
            .expect("retry should run");
        if done {
            return true;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    false
}

#[gpui_kit::test]
fn drain_surfaces_async_write_error_after_discarded_write_and_teardown(cx: &mut TestAppContext) {
    let window = echo_window(cx);
    let (failure, second_changed) = window
        .update(cx, |view, _window, cx| {
            let state = view.state();
            {
                let mut state = state.borrow_mut();
                state
                    .session
                    .install_test_writer(Box::new(FailingWriter), 64)
                    .expect("test writer should start");
                state.session.write(b"trigger").expect("first write queues");
                let deadline = Instant::now() + Duration::from_secs(2);
                while Instant::now() < deadline && state.session.write(b"mouse").is_ok() {
                    std::thread::sleep(Duration::from_millis(5));
                }
                state.session.close_pseudo_terminal_for_test();
            }
            view.drain(cx);
            (
                view.failure(),
                state.borrow_mut().drain_with_clipboard(|| None),
            )
        })
        .expect("state drain should run");

    assert!(
        failure
            .as_deref()
            .is_some_and(|message| message.contains("broken pty pipe")),
        "expected broken pipe failure, got {failure:?}"
    );
    assert!(!second_changed, "failure must be surfaced only once");

    let banner_rendered = cx
        .update_window(window.into(), |_root, window, cx| {
            window.render_frame(cx);
            let visible = window.try_find("dismiss-terminal-failure").is_some();
            if visible {
                window.click("dismiss-terminal-failure", cx);
            }
            visible
        })
        .expect("window should render");
    assert!(
        banner_rendered,
        "terminal view must render the failure banner"
    );
    assert_eq!(
        window.update(cx, |view, _, _| view.failure()).unwrap(),
        None,
        "dismissing the banner must clear the failure"
    );
}

#[gpui_kit::test]
fn confirmed_paste_is_retained_when_input_queue_is_temporarily_full(cx: &mut TestAppContext) {
    let window = echo_window(cx);
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let entered = Arc::new((Mutex::new(false), Condvar::new()));
    let written = Arc::new(Mutex::new(Vec::new()));
    let sink = BlockingWriter {
        gate: Arc::clone(&gate),
        entered: Arc::clone(&entered),
        written: Arc::clone(&written),
    };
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
    wait_until_flag(&entered);

    cx.write_to_clipboard(ClipboardItem::new_string("line1\nline2".to_owned()));
    let (retained, failure) = window
        .update(cx, |view, _, cx| {
            clipboard::paste(view, cx);
            clipboard::send_pending(view, cx);
            (view.pending_paste.clone(), view.failure())
        })
        .unwrap();
    assert_eq!(retained.as_deref(), Some("line1\nline2"));
    assert!(failure.as_deref().is_some_and(|msg| msg.contains("full")));

    *gate.0.lock().unwrap() = true;
    gate.1.notify_all();
    assert!(retry_pending_until_sent(&window, cx));
    let expected = crate::clipboard::encode_paste("line1\nline2", false).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline && !written.lock().unwrap().ends_with(&expected) {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(written.lock().unwrap().ends_with(&expected));
}
