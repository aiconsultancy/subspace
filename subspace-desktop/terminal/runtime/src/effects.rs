//! The clipboard sequences a program sends, and the replies it reads back
//! (REQ-24).
//!
//! libghostty normalises OSC 52 and its relatives into two callbacks, and
//! both have to answer before they return, while the VT stream is paused. A
//! session's clipboard, though, belongs to GPUI and is only reachable from
//! the foreground with an `App`. The two meet in [`ClipboardEffects`], a
//! cell the callbacks and the view share:
//!
//! - A **write** the policy allows is granted at once and the text queued.
//!   The view takes the queue after every drain and puts it on the real
//!   clipboard. OSC 52 discards the reply anyway, so nothing is lost by
//!   answering before the clipboard is set.
//! - A **read** is answered from [`ClipboardEffects::offered`], which the
//!   view fills from the real clipboard before each drain and only while
//!   the policy allows reads. A refused read replies with nothing at all,
//!   so no clipboard content is exposed (REQ-24).
//! - The **reply bytes** libghostty writes for a read, and for every other
//!   query a program makes, are queued the same way and written to the
//!   pseudo-terminal after the drain: the callback may not touch the session
//!   it was called from.
//!
//! The callbacks never keep the cell borrowed across a reply, because a
//! reply runs the pty-write callback inside it and a second borrow would
//! panic (libghostty-rs documents this, and a panic in a callback aborts).
//! No desktop-notification callback is installed (libghostty-rs issue 101).

use std::cell::RefCell;
use std::rc::Rc;

use libghostty_vt::Terminal;
use libghostty_vt::terminal::{
    ClipboardLocation, ClipboardRead, ClipboardReadError, ClipboardReplyContent, ClipboardWrite,
};

use crate::clipboard::TerminalClipboard;
use crate::error::{SessionError, emulator_error};

/// The MIME type OSC 52 carries.
const TEXT_PLAIN: &str = "text/plain";

/// One clipboard write a program asked for, waiting for the foreground.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ClipboardWriteRequest {
    /// Which clipboard the program named.
    pub(crate) primary: bool,
    /// The text to put on it.
    pub(crate) text: String,
}

/// Incremental byte scanner that detects completed clipboard-read queries for
/// both OSC 52 (`ESC ] 52 ; <targets> ; ? BEL|ST`) and Kitty OSC 5522
/// (`ESC ] 5522 ; <metadata> ; <payload> BEL|ST`), including C1 `0x9d` / `0x9c`
/// forms across chunk boundaries, so the foreground reads the OS clipboard only
/// on the drain that delivers the terminating byte.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum ClipboardScanState {
    #[default]
    Ground,
    Escape,
    Osc,
    Osc5,
    Osc52,
    Osc52Targets,
    Osc52PayloadStart,
    Osc52QueryReady,
    Osc55,
    Osc552,
    Osc5522,
    Osc5522Body,
    OscIgnore,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct ClipboardReadDetector {
    state: ClipboardScanState,
}

impl ClipboardReadDetector {
    /// Feed one output slice and return `true` if it completes an OSC 52 `?`
    /// or Kitty OSC 5522 sequence (exited by `BEL`, `0x9c`, `ESC`, or `0x9d`,
    /// matching VT500/libghostty `osc_end` dispatch timing).
    pub(crate) fn scan(&mut self, bytes: &[u8]) -> bool {
        let mut saw_query = false;
        for &byte in bytes {
            let (next, matched) = step_clipboard_scan(self.state, byte);
            self.state = next;
            if matched {
                saw_query = true;
            }
        }
        saw_query
    }
}

fn step_clipboard_scan(state: ClipboardScanState, byte: u8) -> (ClipboardScanState, bool) {
    if matches!(byte, 0x18 | 0x1a) {
        return (ClipboardScanState::Ground, false);
    }
    if matches!(
        state,
        ClipboardScanState::Osc52QueryReady | ClipboardScanState::Osc5522Body
    ) {
        return match byte {
            0x07 | 0x9c => (ClipboardScanState::Ground, true),
            // In VT500/libghostty, ESC or C1 OSC immediately executes osc_end
            // before any trailing `\` arrives, firing on_clipboard_read here.
            0x1b => (ClipboardScanState::Escape, true),
            0x9d => (ClipboardScanState::Osc, true),
            _ if state == ClipboardScanState::Osc5522Body => {
                (ClipboardScanState::Osc5522Body, false)
            }
            _ => (ClipboardScanState::OscIgnore, false),
        };
    }
    match byte {
        0x1b => (ClipboardScanState::Escape, false),
        0x9d => (ClipboardScanState::Osc, false),
        0x07 | 0x9c => (ClipboardScanState::Ground, false),
        _ => (step_clipboard_data(state, byte), false),
    }
}

fn step_clipboard_data(state: ClipboardScanState, byte: u8) -> ClipboardScanState {
    match (state, byte) {
        (ClipboardScanState::Escape, b']') => ClipboardScanState::Osc,
        (ClipboardScanState::Osc, b'5') => ClipboardScanState::Osc5,
        (ClipboardScanState::Osc5, b'2') => ClipboardScanState::Osc52,
        (ClipboardScanState::Osc52, b';') => ClipboardScanState::Osc52Targets,
        (ClipboardScanState::Osc52Targets, b';') => ClipboardScanState::Osc52PayloadStart,
        (ClipboardScanState::Osc52Targets, _) => ClipboardScanState::Osc52Targets,
        (ClipboardScanState::Osc52PayloadStart, b'?') => ClipboardScanState::Osc52QueryReady,
        (ClipboardScanState::Osc5, b'5') => ClipboardScanState::Osc55,
        (ClipboardScanState::Osc55, b'2') => ClipboardScanState::Osc552,
        (ClipboardScanState::Osc552, b'2') => ClipboardScanState::Osc5522,
        (ClipboardScanState::Osc5522, b';') => ClipboardScanState::Osc5522Body,
        (ClipboardScanState::Osc52PayloadStart | ClipboardScanState::OscIgnore, _) => {
            ClipboardScanState::OscIgnore
        }
        _ => ClipboardScanState::Ground,
    }
}

/// On-demand clipboard read state: the incremental byte scanner and the text
/// offered for the current batch.
#[derive(Default)]
struct ReadOffer {
    text: Option<String>,
    scanner: ClipboardReadDetector,
}

/// Maximum pending emulator control reply bytes held in foreground memory
/// while the PTY writer is busy before recording an overflow error.
pub(crate) const MAX_PENDING_REPLY_BYTES: usize = 1024 * 1024;

/// Framing overhead reserved when estimating the encoded size of an OSC 52
/// clipboard read response before emitting it.
const OSC52_REPLY_OVERHEAD_BYTES: usize = 32;
const BASE64_INPUT_BYTES: usize = 3;
const BASE64_OUTPUT_BYTES: usize = 4;

/// Bounded buffer for emulator control replies waiting to be sent to the PTY.
struct ReplyBuffer {
    bytes: Vec<u8>,
    cap: usize,
    overflowed: bool,
}

impl Default for ReplyBuffer {
    fn default() -> Self {
        Self {
            bytes: Vec::new(),
            cap: MAX_PENDING_REPLY_BYTES,
            overflowed: false,
        }
    }
}

impl ReplyBuffer {
    fn push(&mut self, data: &[u8]) {
        if self.overflowed {
            return;
        }
        if self.bytes.len().saturating_add(data.len()) > self.cap {
            // Keep already-accepted replies intact so unrelated buffered responses
            // are not lost when a subsequent reply exceeds the foreground cap,
            // while refusing further replies until the overflow is surfaced.
            self.overflowed = true;
            return;
        }
        self.bytes.extend_from_slice(data);
    }

    fn prepend(&mut self, mut unsent: Vec<u8>) -> bool {
        if unsent.is_empty() {
            return self.overflowed;
        }
        if unsent.len().saturating_add(self.bytes.len()) > self.cap {
            // Preserve the older accepted FIFO replies and drop only the excess
            // newer bytes that do not fit within the cap.
            if unsent.len() <= self.cap {
                self.bytes = unsent;
            }
            self.overflowed = true;
            return true;
        }
        unsent.extend_from_slice(&self.bytes);
        self.bytes = unsent;
        self.overflowed
    }
}

/// What a session's clipboard callbacks and its view share.
#[derive(Default)]
pub(crate) struct ClipboardEffects {
    /// The policy both callbacks answer by, which a reload replaces.
    policy: TerminalClipboard,
    /// On-demand clipboard read state for OSC 52 queries.
    read: ReadOffer,
    /// The writes a program asked for, for the view to apply.
    writes: Vec<ClipboardWriteRequest>,
    /// The bounded bytes libghostty wrote for the program, for the view to send.
    replies: ReplyBuffer,
}

impl ClipboardEffects {
    /// The shared cell for one session.
    pub(crate) fn new(policy: TerminalClipboard) -> Rc<RefCell<Self>> {
        Rc::new(RefCell::new(Self {
            policy,
            ..Self::default()
        }))
    }

    /// Answer by a new policy, which a configuration reload brings
    /// (REQ-33).
    pub(crate) fn restyle(&mut self, policy: TerminalClipboard) {
        self.policy = policy;
        self.read.text = None;
    }

    /// Whether a program may read the clipboard at all (REQ-24).
    #[cfg(test)]
    pub(crate) fn offers_reads(&self) -> bool {
        self.policy.allows_program_read()
    }

    /// Hold the clipboard text a program may read during the next drain.
    pub(crate) fn offer(&mut self, text: Option<String>) {
        self.read.text = text;
    }

    /// Scan an incoming PTY output slice for an OSC 52 read query and report
    /// whether the OS clipboard should be read under the active policy.
    pub(crate) fn should_read_clipboard(&mut self, bytes: &[u8]) -> bool {
        let saw_query = self.read.scanner.scan(bytes);
        saw_query && self.policy.allows_program_read()
    }

    /// Take the writes a program asked for.
    pub(crate) fn take_writes(&mut self) -> Vec<ClipboardWriteRequest> {
        std::mem::take(&mut self.writes)
    }

    /// Take the bytes libghostty wrote for the program.
    pub(crate) fn take_replies(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.replies.bytes)
    }
}

/// Re-prepend unsent reply bytes after a temporary full-queue refusal so the
/// next drain retries them in FIFO order while staying within the byte cap.
/// Returns `true` if restoring exceeded the reply buffer cap.
pub(crate) fn restore_replies(effects: &mut ClipboardEffects, unsent: Vec<u8>) -> bool {
    effects.replies.prepend(unsent)
}

/// Return and clear whether accumulated control replies exceeded the cap.
pub(crate) fn take_reply_overflow(effects: &mut ClipboardEffects) -> bool {
    std::mem::take(&mut effects.replies.overflowed)
}

#[cfg(test)]
pub(crate) fn set_reply_cap(effects: &mut ClipboardEffects, cap: usize) {
    effects.replies.cap = cap;
}

#[cfg(test)]
pub(crate) fn pending_reply_len(effects: &ClipboardEffects) -> usize {
    effects.replies.bytes.len()
}

/// Install the three callbacks one session needs, so a program's clipboard
/// sequences and query replies reach the view (REQ-24).
pub(crate) fn install(
    terminal: &mut Terminal<'static, 'static>,
    effects: &Rc<RefCell<ClipboardEffects>>,
) -> Result<(), SessionError> {
    let writes = Rc::clone(effects);
    terminal
        .on_clipboard_write(move |_terminal, request| answer_write(&writes, request))
        .map_err(emulator_error)?;
    let reads = Rc::clone(effects);
    terminal
        .on_clipboard_read(move |_terminal, request| answer_read(&reads, request))
        .map_err(emulator_error)?;
    let replies = Rc::clone(effects);
    terminal
        .on_pty_write(move |_terminal, bytes| {
            replies.borrow_mut().replies.push(bytes);
        })
        .map_err(emulator_error)?;
    Ok(())
}

/// Answer a program's clipboard write: queue the text for the view when the
/// policy allows it, and deny it otherwise (REQ-24).
fn answer_write(effects: &Rc<RefCell<ClipboardEffects>>, request: ClipboardWrite<'_>) {
    let queued = queue_write(effects, &request);
    // The borrow is over: a reply may run the pty-write callback, which
    // borrows the same cell.
    match queued {
        true => request.reply(Ok(()), false),
        false => request.reply(
            Err(libghostty_vt::terminal::ClipboardWriteError::Denied),
            false,
        ),
    }
}

/// Queue the text of an allowed write, and report whether it was allowed.
fn queue_write(effects: &Rc<RefCell<ClipboardEffects>>, request: &ClipboardWrite<'_>) -> bool {
    let mut effects = effects.borrow_mut();
    if !effects.policy.allows_program_write() {
        return false;
    }
    let Some(text) = written_text(request) else {
        return false;
    };
    effects.writes.push(ClipboardWriteRequest {
        primary: is_primary(request.location()),
        text,
    });
    true
}

/// The text of a write's first text representation, and nothing for a write
/// carrying no text, which includes the empty write that clears a
/// clipboard.
fn written_text(request: &ClipboardWrite<'_>) -> Option<String> {
    request
        .contents()
        .filter(|content| content.mime.starts_with("text/"))
        .map(|content| String::from_utf8_lossy(content.data).into_owned())
        .next()
}

enum ReadAnswer {
    Denied,
    Oversized,
    Text(String),
}

/// Answer a program's clipboard read: the offered text when the policy
/// allows reads and the encoded response fits the reply cap, a complete empty
/// response when an allowed clipboard exceeds the reply cap, and a silent
/// protocol denial when policy refuses reads (REQ-24).
fn answer_read(effects: &Rc<RefCell<ClipboardEffects>>, request: ClipboardRead<'_>) {
    let answer = read_answer(effects);
    // The borrow is over before the reply, which writes to the
    // pseudo-terminal through the pty-write callback.
    match answer {
        ReadAnswer::Denied => request.reply(Err(ClipboardReadError::Denied), &[], false),
        ReadAnswer::Oversized => {
            let empty = [ClipboardReplyContent::new(TEXT_PLAIN, b"")];
            request.reply(Ok(&empty), &[], false);
        }
        ReadAnswer::Text(text) => {
            let contents = [ClipboardReplyContent::new(TEXT_PLAIN, text.as_bytes())];
            request.reply(Ok(&contents), &[], false);
        }
    }
}

/// Resolve policy and size cap for a clipboard read while holding the borrow.
fn read_answer(effects: &Rc<RefCell<ClipboardEffects>>) -> ReadAnswer {
    let effects = effects.borrow();
    if !effects.policy.allows_program_read() {
        return ReadAnswer::Denied;
    }
    let Some(text) = effects.read.text.as_ref() else {
        return ReadAnswer::Denied;
    };
    let encoded_len = text
        .len()
        .div_ceil(BASE64_INPUT_BYTES)
        .saturating_mul(BASE64_OUTPUT_BYTES)
        .saturating_add(OSC52_REPLY_OVERHEAD_BYTES);
    if encoded_len > effects.replies.cap {
        return ReadAnswer::Oversized;
    }
    ReadAnswer::Text(text.clone())
}

/// Whether a location names the primary selection, which only Linux has.
fn is_primary(location: ClipboardLocation) -> bool {
    matches!(
        location,
        ClipboardLocation::Primary | ClipboardLocation::Selection
    )
}

#[cfg(test)]
mod tests {
    use libghostty_vt::Terminal;
    use subspace_ghostty_config::{ClipboardAccess, GhosttyConfig};

    use crate::clipboard::TerminalClipboard;
    use crate::effects::{ClipboardEffects, install};

    /// The clipboard policy of a configuration with the given access.
    fn policy(read: ClipboardAccess, write: ClipboardAccess) -> TerminalClipboard {
        TerminalClipboard::from_config(&GhosttyConfig {
            clipboard_read: read,
            clipboard_write: write,
            ..GhosttyConfig::default()
        })
    }

    /// A terminal with the clipboard callbacks installed.
    fn terminal(
        policy: TerminalClipboard,
    ) -> (
        Terminal<'static, 'static>,
        std::rc::Rc<std::cell::RefCell<ClipboardEffects>>,
    ) {
        let mut terminal = Terminal::new(20, 3).expect("a terminal");
        let effects = ClipboardEffects::new(policy);
        install(&mut terminal, &effects).expect("the callbacks should install");
        (terminal, effects)
    }

    /// An OSC 52 write of `aGk=`, which is `hi`.
    const WRITE_HI: &[u8] = b"\x1b]52;c;aGk=\x07";

    /// An OSC 52 read request.
    const READ: &[u8] = b"\x1b]52;c;?\x07";

    #[test]
    fn an_allowed_write_is_queued_for_the_view() {
        let (mut terminal, effects) = terminal(TerminalClipboard::default());

        terminal.vt_write(WRITE_HI);
        let writes = effects.borrow_mut().take_writes();

        assert_eq!(writes.len(), 1, "{writes:?}");
        assert_eq!(writes[0].text, "hi");
        assert!(!writes[0].primary, "OSC 52 c is the system clipboard");
    }

    #[test]
    fn a_denied_or_asked_write_reaches_no_clipboard() {
        for access in [ClipboardAccess::Deny, ClipboardAccess::Ask] {
            let (mut terminal, effects) = terminal(policy(ClipboardAccess::Ask, access));

            terminal.vt_write(WRITE_HI);

            assert!(
                effects.borrow_mut().take_writes().is_empty(),
                "{access:?} should write nothing"
            );
        }
    }

    #[test]
    fn a_read_is_refused_with_no_reply_and_no_content() {
        let (mut terminal, effects) = terminal(TerminalClipboard::default());
        effects.borrow_mut().offer(Some("secret".to_owned()));

        terminal.vt_write(READ);
        let replies = effects.borrow_mut().take_replies();

        assert!(
            !String::from_utf8_lossy(&replies).contains("secret"),
            "the clipboard must not be exposed: {replies:?}"
        );
    }

    #[test]
    fn a_read_is_answered_only_when_the_configuration_allows_it() {
        let (mut terminal, effects) =
            terminal(policy(ClipboardAccess::Allow, ClipboardAccess::Allow));
        effects.borrow_mut().offer(Some("hi".to_owned()));
        assert!(effects.borrow().offers_reads());

        terminal.vt_write(READ);
        let replies = effects.borrow_mut().take_replies();

        assert!(
            String::from_utf8_lossy(&replies).contains("aGk="),
            "the reply should carry the clipboard: {replies:?}"
        );
    }

    #[test]
    fn a_reload_replaces_the_policy_and_drops_the_offered_text() {
        let (mut terminal, effects) =
            terminal(policy(ClipboardAccess::Allow, ClipboardAccess::Allow));
        effects.borrow_mut().offer(Some("hi".to_owned()));

        effects
            .borrow_mut()
            .restyle(policy(ClipboardAccess::Deny, ClipboardAccess::Deny));
        terminal.vt_write(READ);
        terminal.vt_write(WRITE_HI);

        assert!(!effects.borrow().offers_reads());
        assert!(effects.borrow_mut().take_writes().is_empty());
        let replies = effects.borrow_mut().take_replies();
        assert!(
            !String::from_utf8_lossy(&replies).contains("aGk="),
            "{replies:?}"
        );
    }

    #[test]
    fn osc52_detector_triggers_on_terminator_including_split_drains() {
        let mut detector = crate::effects::ClipboardReadDetector::default();

        assert!(!detector.scan(b"plain terminal output\r\n"));
        assert!(!detector.scan(b"\x1b[32mgreen\x1b[0m\x1b]0;title\x07"));
        assert!(!detector.scan(WRITE_HI));

        assert!(detector.scan(READ));
        assert!(detector.scan(b"\x1b]52;;?\x07"));
        assert!(detector.scan(b"\x9d52;cp;?\x9c"));
        assert!(detector.scan(b"\x1b]52;c;?\x1b\\"));
        assert!(detector.scan(b"\x1b]5522;type=read;dGV4dC9wbGFpbg==\x1b\\"));
        assert!(!detector.scan(b"\x1b]5522;type=read;dGV4dC9wbGFpbg=="));
        assert!(detector.scan(b"\x07"));

        // Split between `?` and BEL across two separate drains.
        assert!(!detector.scan(b"\x1b]52;c;?"));
        assert!(detector.scan(b"\x07"));
        assert!(!detector.scan(b"trailing text"));

        // Split across `?`, ESC, and `\` in three separate drains: VT500/libghostty
        // dispatches osc_end on ESC before `\` arrives.
        assert!(!detector.scan(b"\x1b]52;c;?"));
        assert!(detector.scan(b"\x1b"));
        assert!(!detector.scan(b"\\"));
    }

    fn feed_chunks(
        terminal: &mut Terminal<'static, 'static>,
        effects: &std::rc::Rc<std::cell::RefCell<ClipboardEffects>>,
        chunks: &[&[u8]],
    ) -> (usize, Vec<u8>) {
        let mut clipboard_reads = 0usize;
        for chunk in chunks {
            if effects.borrow_mut().should_read_clipboard(chunk) {
                clipboard_reads += 1;
                effects.borrow_mut().offer(Some("hi".to_owned()));
            }
            terminal.vt_write(chunk);
            effects.borrow_mut().offer(None);
        }
        let replies = effects.borrow_mut().take_replies();
        (clipboard_reads, replies)
    }

    #[test]
    fn kitty_osc5522_read_is_detected_and_answered_on_demand() {
        let (mut terminal, effects) =
            terminal(policy(ClipboardAccess::Allow, ClipboardAccess::Allow));
        let (clipboard_reads, replies) = feed_chunks(
            &mut terminal,
            &effects,
            &[b"\x1b]5522;type=read;dGV4dC9wbGFpbg==", b"\x1b\\"],
        );
        assert_eq!(clipboard_reads, 1);
        assert!(
            String::from_utf8_lossy(&replies).contains("aGk="),
            "OSC 5522 read must reply with clipboard contents: {replies:?}"
        );
    }

    #[test]
    fn oversized_clipboard_read_returns_empty_osc52_without_dropping_prior_replies() {
        let (mut terminal, effects) =
            terminal(policy(ClipboardAccess::Allow, ClipboardAccess::Allow));
        crate::effects::set_reply_cap(&mut effects.borrow_mut(), 64);
        let _ = crate::effects::restore_replies(&mut effects.borrow_mut(), b"\x1b[1;1R".to_vec());
        effects.borrow_mut().offer(Some("x".repeat(200)));

        terminal.vt_write(READ);
        let overflowed = crate::effects::take_reply_overflow(&mut effects.borrow_mut());
        let replies = effects.borrow_mut().take_replies();

        assert!(
            !overflowed,
            "oversized clipboard read must emit an empty OSC 52 reply without overflowing"
        );
        assert_eq!(
            replies, b"\x1b[1;1R\x1b]52;c;\x07",
            "prior buffered replies must stay intact followed by a complete empty OSC 52 reply"
        );
    }

    #[test]
    fn split_osc52_read_between_query_and_terminator_still_replies() {
        let (mut terminal, effects) =
            terminal(policy(ClipboardAccess::Allow, ClipboardAccess::Allow));

        // Simulate two separate drains: first carries `?`, second carries BEL.
        let (clipboard_reads, replies) =
            feed_chunks(&mut terminal, &effects, &[b"\x1b]52;c;?", b"\x07"]);
        assert_eq!(clipboard_reads, 1);
        assert!(
            String::from_utf8_lossy(&replies).contains("aGk="),
            "split OSC 52 read must reply with clipboard contents: {replies:?}"
        );

        // Repeat with 7-bit ST split across three drains (`?`, `ESC`, `\`).
        let (st_reads, st_replies) =
            feed_chunks(&mut terminal, &effects, &[b"\x1b]52;c;?", b"\x1b", b"\\"]);
        assert_eq!(st_reads, 1);
        assert!(
            String::from_utf8_lossy(&st_replies).contains("aGk="),
            "ST-split OSC 52 read must reply with clipboard contents: {st_replies:?}"
        );
    }
}
