//! Starting a session: the emulator, the pseudo-terminal, the program and the
//! one reader thread that feeds the session (REQ-09, REQ-16, REQ-28).

// qual:allow(coupling, max_instability=0.84) reason: "Starting a session draws the command, the grid, the program name, the exit mapping and the error type together, and only the session module depends on it. Every dependency points at a leaf module."

mod writer;

use std::io::Read;
use std::sync::Arc;
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};

pub(crate) use writer::{SessionWriter, WriteError};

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

/// Open the pseudo-terminal, start the writer thread, then start the program and reader.
pub(crate) fn start(
    plan: &Launch,
    size: SessionSize,
    program: &ProgramName,
) -> Result<Started, SessionError> {
    start_with_capacity(plan, size, program, OUTPUT_CHANNEL_CAPACITY, None)
}

#[cfg(test)]
pub(crate) fn start_with_output_capacity(
    plan: &Launch,
    size: SessionSize,
    program: &ProgramName,
    output_capacity: usize,
    blocked_sends: Option<Arc<AtomicUsize>>,
) -> Result<Started, SessionError> {
    start_with_capacity(plan, size, program, output_capacity, blocked_sends)
}

#[cfg(not(test))]
type BlockedCounter = Option<()>;

#[cfg(test)]
type BlockedCounter = Option<Arc<AtomicUsize>>;

fn start_with_capacity(
    plan: &Launch,
    size: SessionSize,
    program: &ProgramName,
    output_capacity: usize,
    blocked_sends: BlockedCounter,
) -> Result<Started, SessionError> {
    let terminal = create_terminal(size, plan.scrollback_limit_bytes)?;
    let PtyPair { slave, master } = open_pty(size)?;
    // Take the writer and start its thread before spawning the child so writer
    // startup failure cannot leave an orphan child running.
    let raw_writer = master.take_writer().map_err(pseudo_terminal_error)?;
    let writer = SessionWriter::spawn(raw_writer)?;
    let child = spawn_child(slave.as_ref(), command::build_command(plan), program)?;
    drop(slave);
    let reader = start_reader(master.as_ref(), child, output_capacity, blocked_sends)?;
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
    output_capacity: usize,
    blocked_sends: BlockedCounter,
) -> Result<Reader, SessionError> {
    let reader = master.try_clone_reader().map_err(pseudo_terminal_error)?;
    let killer = child.clone_killer();
    let pid = child.process_id();
    let exited = Arc::new(AtomicBool::new(false));
    let (sender, output) = mpsc::sync_channel(output_capacity);
    let status = spawn_waiter_thread(child, Arc::clone(&exited))?;
    spawn_reader_thread(reader, status, sender, blocked_sends)?;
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
    blocked_sends: BlockedCounter,
) -> Result<(), SessionError> {
    std::thread::Builder::new()
        .name("subspace-terminal-reader".to_owned())
        .spawn(move || read_until_exit(reader, &status, &sender, blocked_sends.as_ref()))
        .map(|_handle| ())
        .map_err(|error| reader_error(&error))
}

/// Read batches until the stream ends, then send the program's exit.
#[cfg(not(test))]
fn read_until_exit(
    mut reader: Box<dyn Read + Send>,
    status: &Receiver<SessionExit>,
    sender: &SyncSender<Update>,
    _blocked_sends: Option<&()>,
) {
    if !send_output(reader.as_mut(), sender) {
        return;
    }
    let exit = status.recv().unwrap_or(SessionExit::Code(-1));
    let _ = sender.send(Update::Exit(exit));
}

#[cfg(test)]
fn read_until_exit(
    mut reader: Box<dyn Read + Send>,
    status: &Receiver<SessionExit>,
    sender: &SyncSender<Update>,
    blocked_sends: Option<&Arc<AtomicUsize>>,
) {
    if !send_output_counting(reader.as_mut(), sender, blocked_sends.map(Arc::as_ref)) {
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
#[cfg(not(test))]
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

#[cfg(test)]
fn send_output(reader: &mut dyn Read, sender: &SyncSender<Update>) -> bool {
    send_output_counting(reader, sender, None)
}

#[cfg(test)]
fn send_output_counting(
    reader: &mut dyn Read,
    sender: &SyncSender<Update>,
    blocked_sends: Option<&AtomicUsize>,
) -> bool {
    let mut buffer = [0u8; READ_BUFFER_BYTES];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => return true,
            Ok(count) => {
                let update = Update::Output(buffer[..count].to_vec());
                match sender.try_send(update) {
                    Ok(()) => (),
                    Err(mpsc::TrySendError::Full(update)) => {
                        if let Some(counter) = blocked_sends {
                            counter.fetch_add(1, Ordering::SeqCst);
                        }
                        if sender.send(update).is_err() {
                            return false;
                        }
                    }
                    Err(mpsc::TrySendError::Disconnected(_)) => return false,
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => (),
            Err(_) => return true,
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
