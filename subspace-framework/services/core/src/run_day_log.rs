//! Bounded JSON Lines chunks for the most recent local dates with writes.
//! The dated file is canonical; the stable live file mirrors its current chunk.

mod files;
mod lock;
mod marker;
mod migration;
mod retention;

use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::{Local, NaiveDate};

pub use marker::generation;

const DEFAULT_MAX_BYTES: u64 = 5 << 20;
const DEFAULT_MAX_DATES: usize = 5;

/// A date's chunk bound and the number of dates retained, including the active date.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    max_bytes: u64,
    max_dates: usize,
}

impl Limits {
    pub fn new(max_file_bytes: u64, max_dates: usize) -> Self {
        Self {
            max_bytes: max_file_bytes,
            max_dates: max_dates.max(1),
        }
    }
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_bytes: DEFAULT_MAX_BYTES,
            max_dates: DEFAULT_MAX_DATES,
        }
    }
}

struct OpenHandles {
    date: NaiveDate,
    #[cfg(unix)]
    dated: File,
    live: File,
}

/// One writer, externally synchronized when shared between recorders.
pub struct RunDayLog {
    live: PathBuf,
    limits: Limits,
    clock: Arc<dyn Fn() -> NaiveDate + Send + Sync>,
    lock_file: Arc<File>,
    active: Option<NaiveDate>,
    generation: Option<String>,
    handles: Option<OpenHandles>,
}

impl RunDayLog {
    pub fn open(live_path: &Path, limits: Limits) -> io::Result<Self> {
        Self::open_with_clock(live_path, limits, Arc::new(|| Local::now().date_naive()))
    }

    /// Supplies date selection without changing callers' serialized timestamps.
    pub fn open_with_clock(
        live_path: &Path,
        limits: Limits,
        clock: Arc<dyn Fn() -> NaiveDate + Send + Sync>,
    ) -> io::Result<Self> {
        files::prepare(live_path, limits.max_bytes)?;
        let lock_file = Arc::new(lock::open_lock_file(live_path)?);
        let _guard = lock::hold(Arc::clone(&lock_file))?;
        migration::once(live_path, limits);
        retention::prune(live_path, limits.max_dates, None)?;
        files::bound_existing(live_path, limits.max_bytes)?;
        Ok(Self {
            live: live_path.to_path_buf(),
            limits,
            clock,
            lock_file,
            active: None,
            generation: None,
            handles: None,
        })
    }

    /// Appends one complete line, rejecting oversized input before any rollover.
    /// A filesystem failure drops this write; it never enables unbounded appends.
    pub fn append(&mut self, complete_line: &[u8]) -> io::Result<()> {
        validate_line(complete_line, self.limits.max_bytes)?;
        let _guard = lock::hold_verified(&self.live, &mut self.lock_file)?;
        let date = (self.clock)();
        let dated = retention::dated_path(&self.live, date);
        self.rotate_day_if_needed(date, &dated)?;
        self.prepare_chunk(date, &dated, complete_line.len() as u64)?;
        self.write_line(date, &dated, complete_line)
    }

    pub fn live_path(&self) -> &Path {
        &self.live
    }

    fn rotate_day_if_needed(&mut self, date: NaiveDate, dated: &Path) -> io::Result<()> {
        let missing_dated = files::regular(dated)?.is_none();
        if self.active == Some(date) && !missing_dated {
            return Ok(());
        }
        self.handles = None;
        retention::prune(&self.live, self.limits.max_dates, Some(date))
    }

    fn prepare_chunk(&mut self, date: NaiveDate, dated: &Path, bytes: u64) -> io::Result<()> {
        let current = generation(&self.live)?;
        let handles_ok = match self.handles_match(date, dated) {
            Ok(matches) => matches,
            Err(_) => {
                self.handles = None;
                false
            }
        };
        if self.active != Some(date)
            || self.generation.as_deref() != current.as_deref()
            || !handles_ok
        {
            self.handles = None;
        }
        let (live_size, dated_size) = self.current_sizes(date, dated)?;
        let rollover = exceeds_chunk(dated_size, bytes, self.limits.max_bytes);
        let state = ChunkState {
            date,
            generation: current,
            sizes: (live_size, dated_size),
            rollover,
        };
        if !state.needs_restore(self.active, self.generation.as_deref()) {
            return Ok(());
        }
        self.handles = None;
        truncate_if_full(dated, rollover)?;
        self.restore(state.date, dated)
    }

    fn handles_match(&self, date: NaiveDate, dated: &Path) -> io::Result<bool> {
        let Some(handles) = &self.handles else {
            return Ok(false);
        };
        if handles.date != date {
            return Ok(false);
        }
        #[cfg(unix)]
        let dated_ok = files::matches_path(&handles.dated, dated)?;
        #[cfg(not(unix))]
        let dated_ok = {
            let _ = dated;
            true
        };
        Ok(dated_ok && files::matches_path(&handles.live, &self.live)?)
    }

    fn current_sizes(&self, date: NaiveDate, dated: &Path) -> io::Result<(u64, u64)> {
        if let Some(handles) = &self.handles
            && handles.date == date
        {
            let live_size = handles.live.metadata()?.len();
            #[cfg(unix)]
            let dated_size = handles.dated.metadata()?.len();
            #[cfg(not(unix))]
            let dated_size = files::size(dated)?;
            return Ok((live_size, dated_size));
        }
        Ok((files::size(&self.live)?, files::size(dated)?))
    }

    fn write_line(&mut self, date: NaiveDate, dated: &Path, line: &[u8]) -> io::Result<()> {
        let reopened = self.handles.as_ref().is_none_or(|open| open.date != date);
        if reopened {
            self.handles = Some(OpenHandles {
                date,
                #[cfg(unix)]
                dated: files::open_private(dated)?,
                live: files::open_private(&self.live)?,
            });
        }
        let Some(handles) = self.handles.as_mut() else {
            return Err(io::Error::other("log handles unavailable"));
        };
        if !reopened {
            #[cfg(unix)]
            files::repair_permissions(&handles.dated, dated)?;
            files::repair_permissions(&handles.live, &self.live)?;
        }
        #[cfg(unix)]
        let dated_result =
            files::append_handle(dated, &mut handles.dated, line, self.limits.max_bytes);
        #[cfg(not(unix))]
        let dated_result = {
            // Keep dated handles short-lived on Windows so an idle writer never
            // pins a deleted dated file in delete-pending state across clear/prune.
            let mut dated_file = files::open_private(dated)?;
            files::append_handle(dated, &mut dated_file, line, self.limits.max_bytes)
        };
        let result = dated_result.and_then(|()| {
            files::append_handle(&self.live, &mut handles.live, line, self.limits.max_bytes)
        });
        if result.is_err() {
            self.handles = None;
        }
        result
    }

    fn restore(&mut self, date: NaiveDate, dated: &Path) -> io::Result<()> {
        let chunk = files::read_chunk(dated, self.limits.max_bytes)?;
        let token = marker::reset(&self.live, || files::replace(&self.live, &chunk))?;
        self.active = Some(date);
        self.generation = Some(token);
        Ok(())
    }
}

struct ChunkState {
    date: NaiveDate,
    generation: Option<String>,
    sizes: (u64, u64),
    rollover: bool,
}

impl ChunkState {
    fn needs_restore(&self, active: Option<NaiveDate>, generation: Option<&str>) -> bool {
        active != Some(self.date)
            || generation != self.generation.as_deref()
            || self.rollover
            || self.sizes.0 != self.sizes.1
    }
}

fn exceeds_chunk(size: u64, bytes: u64, limit: u64) -> bool {
    size > limit.saturating_sub(bytes)
}

fn truncate_if_full(path: &Path, full: bool) -> io::Result<()> {
    if full {
        files::truncate(path)?;
    }
    Ok(())
}

fn validate_line(line: &[u8], limit: u64) -> io::Result<()> {
    if line.len() as u64 > limit
        || !line.ends_with(b"\n")
        || line[..line.len().saturating_sub(1)].contains(&b'\n')
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "log record must be one complete line within the byte limit",
        ));
    }
    Ok(())
}

/// Clears managed history without unlinking live or allowing legacy reimport.
/// Resets the generation marker via [`marker::reset`] so open writers drop
/// cached file handles and recover on their next append.
pub fn clear(live_path: &Path) -> io::Result<()> {
    if !files::directory(live_path)?.exists() {
        return Ok(());
    }
    let _guard = lock::acquire(live_path)?;
    let dates = retention::dates(live_path)?;
    marker::reset(live_path, || clear_files(live_path, dates)).map(drop)
}

fn clear_files(live_path: &Path, dates: Vec<(NaiveDate, PathBuf)>) -> io::Result<()> {
    files::truncate(live_path)?;
    for (_, path) in dates {
        files::remove(&path)?;
    }
    Ok(())
}

#[cfg(test)]
mod rollover_tests;
#[cfg(test)]
mod tests;
