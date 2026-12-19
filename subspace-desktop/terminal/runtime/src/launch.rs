//! Starting a session: the emulator, the pseudo-terminal, the program and the
//! one reader thread that feeds the session (REQ-09, REQ-16, REQ-28).

// qual:allow(coupling, max_instability=0.84) reason: "Starting a session draws the command, the grid, the program name, the exit mapping and the error type together, and only the session module depends on it. Every dependency points at a leaf module."

use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::{Arc, Mutex};

use libghostty_vt::Terminal;
use portable_pty::{
    Child, ChildKiller, CommandBuilder, MasterPty, PtyPair, SlavePty, native_pty_system,
};

use crate::command::{self, DEFAULT_SCROLLBACK_LIMIT_BYTES, Launch};
use crate::error::{
    SessionError, emulator_error, pseudo_terminal_error, reader_error, start_error,
};
use crate::exit::{SessionExit, exit_from};
use crate::grid::SessionSize;
use crate::program::ProgramName;

/// The reader thread's buffer size.
const READ_BUFFER_BYTES: usize = 64 * 1024;

/// Maximum number of output batches buffered between the PTY reader thread and
/// the foreground drain loop before applying natural backpressure.
pub(crate) const OUTPUT_CHANNEL_CAPACITY: usize = 256;

/// What the reader thread sends.
pub(crate) enum Update {
    /// Bytes read from the pseudo-terminal.
    Output(Vec<u8>),
    /// The program ended and was reaped.
    Exit(SessionExit),
}

/// The reader thread and the handles that outlive it.
struct Reader {
    output: Receiver<Update>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
    exited: Arc<AtomicBool>,
}

/// Non-blocking handle to a session's dedicated PTY writer thread.
///
/// Keeping PTY writes off the foreground thread prevents an AB-BA deadlock when
/// a large paste echoes back and fills the bounded output channel while the
/// foreground would otherwise be blocked inside `write_all`.
pub(crate) struct SessionWriter {
    sender: Sender<Vec<u8>>,
    error: Arc<Mutex<Option<String>>>,
}

impl SessionWriter {
    /// Start the session's dedicated writer thread.
    pub(crate) fn spawn(writer: Box<dyn Write + Send>) -> Result<Self, SessionError> {
        let (sender, receiver) = mpsc::channel();
        let error = Arc::new(Mutex::new(None));
        let recorded = Arc::clone(&error);
        std::thread::Builder::new()
            .name("subspace-terminal-writer".to_owned())
            .spawn(move || write_until_closed(writer, &receiver, &recorded))
            .map_err(|err| reader_error(&err))?;
        Ok(Self { sender, error })
    }

    /// Queue bytes to be written to the PTY in strict FIFO order.
    pub(crate) fn write(&self, bytes: &[u8]) -> Result<(), String> {
        if let Some(message) = self.last_error() {
            return Err(message);
        }
        if bytes.is_empty() {
            return Ok(());
        }
        self.sender.send(bytes.to_vec()).map_err(|_| {
            self.last_error()
                .unwrap_or_else(|| "the session has closed".to_owned())
        })
    }

    fn last_error(&self) -> Option<String> {
        self.error.lock().ok().and_then(|guard| guard.clone())
    }
}

/// Everything a started program leaves behind for its session.
pub(crate) struct Started {
    /// The emulator, which holds the screen and the scrollback.
    pub(crate) terminal: Terminal<'static, 'static>,
    /// The control end of the pseudo-terminal.
    pub(crate) master: Box<dyn MasterPty + Send>,
    /// The input end of the pseudo-terminal, driven by its writer thread.
    pub(crate) writer: SessionWriter,
    /// The batches the reader thread sends.
    pub(crate) output: Receiver<Update>,
    /// Ends the program when a hangup does not.
    pub(crate) killer: Box<dyn ChildKiller + Send + Sync>,
    /// The program's process id, for the hangup and the foreground check.
    pub(crate) pid: Option<u32>,
    /// Set by the reader thread once the program has been reaped.
    pub(crate) exited: Arc<AtomicBool>,
}

/// Open the pseudo-terminal, start the program and start its reader and writer threads.
pub(crate) fn start(
    plan: &Launch,
    size: SessionSize,
    program: &ProgramName,
) -> Result<Started, SessionError> {
    let terminal = create_terminal(size, plan.scrollback_limit_bytes)?;
    let PtyPair { slave, master } = open_pty(size)?;
    let child = spawn_child(slave.as_ref(), command::build_command(plan), program)?;
    drop(slave);
    let reader = start_reader(master.as_ref(), child)?;
    let raw_writer = master.take_writer().map_err(pseudo_terminal_error)?;
    let writer = SessionWriter::spawn(raw_writer)?;
    Ok(Started {
        terminal,
        master,
        writer,
        output: reader.output,
        killer: reader.killer,
        pid: reader.pid,
        exited: reader.exited,
    })
}

/// Create the emulator for a grid, with the REQ-16 scrollback limit.
fn create_terminal(
    size: SessionSize,
    scrollback_limit_bytes: Option<usize>,
) -> Result<Terminal<'static, 'static>, SessionError> {
    crate::install_logger();
    let mut terminal = Terminal::new(size.columns, size.rows).map_err(emulator_error)?;
    terminal
        .resize(
            size.columns,
            size.rows,
            size.cell_width.into(),
            size.cell_height.into(),
        )
        .map_err(emulator_error)?;
    terminal
        .set_scrollback_max_bytes(scrollback_limit(scrollback_limit_bytes))
        .map_err(emulator_error)?;
    Ok(terminal)
}

/// The scrollback limit in bytes, defaulting to Ghostty's own (REQ-16).
fn scrollback_limit(configured: Option<usize>) -> Option<usize> {
    Some(configured.unwrap_or(DEFAULT_SCROLLBACK_LIMIT_BYTES))
}

/// Open a pseudo-terminal of the given size.
fn open_pty(size: SessionSize) -> Result<PtyPair, SessionError> {
    native_pty_system()
        .openpty(size.pty_size())
        .map_err(pseudo_terminal_error)
}

/// Start the program on the pseudo-terminal's slave end.
fn spawn_child(
    slave: &dyn SlavePty,
    command: CommandBuilder,
    program: &ProgramName,
) -> Result<Box<dyn Child + Send + Sync>, SessionError> {
    slave
        .spawn_command(command)
        .map_err(|error| start_error(program, &error))
}

/// Start the waiter and reader threads and keep what outlives them.
///
/// The waiter reaps the program as soon as it ends. The reader sends the exit
/// only after the stream ends, so the REQ-09 marker follows the last output.
/// On Unix the stream ends when the program closes the terminal. A ConPTY
/// pseudo console keeps its output pipe open after the program ends, so on
/// Windows the session closes it once `exited` is set (see
/// [`crate::session`]).
fn start_reader(
    master: &dyn MasterPty,
    child: Box<dyn Child + Send + Sync>,
) -> Result<Reader, SessionError> {
    let reader = master.try_clone_reader().map_err(pseudo_terminal_error)?;
    let killer = child.clone_killer();
    let pid = child.process_id();
    let exited = Arc::new(AtomicBool::new(false));
    let (sender, output) = mpsc::sync_channel(OUTPUT_CHANNEL_CAPACITY);
    let status = spawn_waiter_thread(child, Arc::clone(&exited))?;
    spawn_reader_thread(reader, status, sender)?;
    Ok(Reader {
        output,
        killer,
        pid,
        exited,
    })
}

/// Run one waiter thread for a session, which reports how the program ended.
fn spawn_waiter_thread(
    child: Box<dyn Child + Send + Sync>,
    exited: Arc<AtomicBool>,
) -> Result<Receiver<SessionExit>, SessionError> {
    let (sender, status) = mpsc::channel();
    std::thread::Builder::new()
        .name("subspace-terminal-waiter".to_owned())
        .spawn(move || wait_for_exit(child, &exited, &sender))
        .map(|_handle| status)
        .map_err(|error| reader_error(&error))
}

/// Reap the program, then mark it gone and pass on its exit (REQ-09).
fn wait_for_exit(
    mut child: Box<dyn Child + Send + Sync>,
    exited: &AtomicBool,
    sender: &Sender<SessionExit>,
) {
    let status = child.wait();
    exited.store(true, Ordering::SeqCst);
    let _ = sender.send(exit_from(status.as_ref()));
}

/// Run one reader thread for a session.
fn spawn_reader_thread(
    reader: Box<dyn Read + Send>,
    status: Receiver<SessionExit>,
    sender: SyncSender<Update>,
) -> Result<(), SessionError> {
    std::thread::Builder::new()
        .name("subspace-terminal-reader".to_owned())
        .spawn(move || read_until_exit(reader, &status, &sender))
        .map(|_handle| ())
        .map_err(|error| reader_error(&error))
}

/// Read batches until the stream ends, then send the program's exit.
fn read_until_exit(
    mut reader: Box<dyn Read + Send>,
    status: &Receiver<SessionExit>,
    sender: &SyncSender<Update>,
) {
    if !send_output(reader.as_mut(), sender) {
        return;
    }
    let exit = status.recv().unwrap_or(SessionExit::Code(-1));
    let _ = sender.send(Update::Exit(exit));
}

/// Send every batch the pseudo-terminal produces until the stream ends.
///
/// Returns `true` when the stream ended normally or errored, and `false` when
/// the receiver disconnected so the reader thread can exit without waiting.
///
/// Never `vt/io::to_reader`: this owns its buffer and sends only the bytes the
/// read filled (libghostty-rs issue 102).
fn send_output(reader: &mut dyn Read, sender: &SyncSender<Update>) -> bool {
    let mut buffer = [0u8; READ_BUFFER_BYTES];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => return true,
            Ok(count) => {
                if sender
                    .send(Update::Output(buffer[..count].to_vec()))
                    .is_err()
                {
                    return false;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => (),
            Err(_) => return true,
        }
    }
}

/// Write queued input batches in order until the session closes or fails.
fn write_until_closed(
    mut writer: Box<dyn Write + Send>,
    receiver: &Receiver<Vec<u8>>,
    recorded_error: &Mutex<Option<String>>,
) {
    while let Ok(bytes) = receiver.recv() {
        if let Err(error) = writer.write_all(&bytes).and_then(|()| writer.flush()) {
            if let Ok(mut guard) = recorded_error.lock() {
                *guard = Some(error.to_string());
            }
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Read;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use crate::command::DEFAULT_SCROLLBACK_LIMIT_BYTES;
    use crate::launch::{Update, scrollback_limit, send_output};

    struct CountingFlood {
        reads: Arc<AtomicUsize>,
    }

    impl Read for CountingFlood {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            let len = buf.len().min(16);
            buf[..len].fill(b'y');
            Ok(len)
        }
    }

    #[test]
    fn the_scrollback_limit_defaults_to_the_ghostty_value() {
        assert_eq!(scrollback_limit(None), Some(DEFAULT_SCROLLBACK_LIMIT_BYTES));
    }

    #[test]
    fn a_configured_scrollback_limit_is_used_as_given() {
        assert_eq!(scrollback_limit(Some(2_048)), Some(2_048));
    }

    #[test]
    fn bounded_output_channel_applies_backpressure_and_unblocks_on_drop() {
        let (sender, receiver) = mpsc::sync_channel::<Update>(2);
        let reads = Arc::new(AtomicUsize::new(0));
        let mut flood = CountingFlood {
            reads: Arc::clone(&reads),
        };
        let handle = std::thread::spawn(move || send_output(&mut flood, &sender));

        let deadline = Instant::now() + Duration::from_secs(2);
        while reads.load(Ordering::SeqCst) < 3 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        // Capacity 2 + 1 blocked in send() => reader cannot run unboundedly ahead.
        assert!(
            reads.load(Ordering::SeqCst) <= 4,
            "bounded channel must apply backpressure: reads={}",
            reads.load(Ordering::SeqCst)
        );

        drop(receiver);
        let completed_normally = handle.join().expect("reader thread must not deadlock");
        assert!(
            !completed_normally,
            "dropping receiver must unblock send_output with disconnected status"
        );
    }
}
