//! Lines that belong among the held ones and the dedupe every added line
//! goes through: by `msgid`, then by time, sender and text.

use std::collections::{HashMap, VecDeque};
use std::hash::Hash;

use subspace_client_irc::{BufferKey, Line};

use super::{Buffer, Entry, HISTORY_MAX, IrcState, LINE_CAP, counts};

/// The buffer already holds this line, such as a JOIN that history repeats
/// right after joining, or a message restored from the store that a bouncer
/// replays ([`SeenIndex`]).
pub(super) fn known(state: &IrcState, line: &Line) -> bool {
    state
        .buffers
        .get(&line.buffer)
        .is_some_and(|buffer| buffer.seen.knows(line))
}

/// The held duplicate's sequence. Prefer an exact message ID before using
/// the same fallback as history deduplication.
pub(super) fn duplicate_seq(buffer: &Buffer, line: &Line) -> Option<i64> {
    let exact = line.id.as_ref().and_then(|id| {
        buffer
            .entries
            .iter()
            .find(|entry| entry.line.id.as_ref() == Some(id))
    });
    let key = fallback(line);
    exact
        .or_else(|| {
            buffer.entries.iter().find(|entry| {
                (line.id.is_none() || entry.line.id.is_none()) && fallback(&entry.line) == key
            })
        })
        .map(|entry| entry.seq)
}

/// A line's identity without a `msgid`: its time, sender and text.
type Fallback = (i64, Option<String>, String);

fn fallback(line: &Line) -> Fallback {
    (
        line.time.timestamp_millis(),
        line.from.as_ref().map(|from| from.to_ascii_lowercase()),
        line.text.clone(),
    )
}

/// Incremental dedupe index of the lines a buffer holds: by `msgid`, then,
/// where either copy has none, by time, sender and text. Refcounted so
/// evicting one entry never hides another that shares the same fallback key.
#[derive(Debug, Clone, Default)]
pub(super) struct SeenIndex {
    ids: HashMap<String, usize>,
    /// Every line by time, sender and text.
    all: HashMap<Fallback, usize>,
    /// Lines without a `msgid`, by time, sender and text.
    anonymous: HashMap<Fallback, usize>,
}

impl PartialEq for SeenIndex {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

impl Eq for SeenIndex {}

impl SeenIndex {
    pub(super) fn has_id(&self, id: &str) -> bool {
        self.ids.contains_key(id)
    }

    pub(super) fn knows(&self, line: &Line) -> bool {
        match &line.id {
            Some(id) => {
                self.ids.contains_key(id)
                    || (!self.anonymous.is_empty() && self.anonymous.contains_key(&fallback(line)))
            }
            None => !self.all.is_empty() && self.all.contains_key(&fallback(line)),
        }
    }

    pub(super) fn add(&mut self, line: &Line) {
        let key = fallback(line);
        match &line.id {
            Some(id) => increment(&mut self.ids, id.clone()),
            None => increment(&mut self.anonymous, key.clone()),
        }
        increment(&mut self.all, key);
    }

    pub(super) fn remove(&mut self, line: &Line) {
        let key = fallback(line);
        match &line.id {
            Some(id) => decrement(&mut self.ids, id),
            None => decrement(&mut self.anonymous, &key),
        }
        decrement(&mut self.all, &key);
    }
}

fn increment<K: Eq + Hash>(counts: &mut HashMap<K, usize>, key: K) {
    *counts.entry(key).or_insert(0) += 1;
}

fn decrement<K: Eq + Hash>(counts: &mut HashMap<K, usize>, key: &K) {
    let Some(count) = counts.get_mut(key) else {
        return;
    };
    if *count <= 1 {
        counts.remove(key);
    } else {
        *count -= 1;
    }
}

/// Lines that belong among the held ones, not before them: what was missed
/// since the newest stored line, the lines around one message, or lines
/// restored from the store. Each goes after the held lines of its time.
/// Lines held already and repeats within `lines` are skipped ([`SeenIndex`]).
/// Only `count`ed lines add to the unread count, as history does; none
/// notifies. A merge never passes `HISTORY_MAX`: the oldest fresh lines go
/// first, and nothing held is dropped.
pub(super) fn merge(state: &mut IrcState, key: &BufferKey, lines: Vec<Line>, count: bool) {
    let words = state.highlights.clone();
    let held = state.buffers.entry(key.clone()).or_default();
    let fresh = fresh(&held.seen, lines);
    let room = HISTORY_MAX.saturating_sub(held.entries.len());
    let skip = fresh.len().saturating_sub(room);
    let kept: Vec<Line> = fresh.into_iter().skip(skip).collect();
    if kept.is_empty() {
        return;
    }
    let first = state.next_seq;
    state.next_seq += kept.len() as i64;
    let buffer = state.buffers.entry(key.clone()).or_default();
    let incoming = make_entries(buffer, kept, first, &words);
    if count {
        incoming
            .iter()
            .for_each(|entry| counts::count_history(buffer, key, entry));
    }
    let existing = std::mem::take(&mut buffer.entries);
    buffer.entries = merge_entries(existing, incoming);
    buffer.history.extra = buffer.entries.len().saturating_sub(LINE_CAP);
}

/// The lines of `lines` that `held` does not hold, without repeats.
fn fresh(held: &SeenIndex, lines: Vec<Line>) -> Vec<Line> {
    let mut batch = SeenIndex::default();
    lines
        .into_iter()
        .filter(|line| {
            let new = !held.knows(line) && !batch.knows(line);
            if new {
                batch.add(line);
            }
            new
        })
        .collect()
}

fn make_entries(buffer: &mut Buffer, lines: Vec<Line>, first: i64, words: &[String]) -> Vec<Entry> {
    (first..)
        .zip(lines)
        .map(|(seq, line)| {
            buffer.seen.add(&line);
            let highlight = super::is_highlight(&line, words);
            Entry {
                seq,
                line,
                highlight,
            }
        })
        .collect()
}

/// Merges `incoming` into `existing` in time order, placing incoming lines
/// after held lines of the same timestamp.
fn merge_entries(existing: VecDeque<Entry>, mut incoming: Vec<Entry>) -> VecDeque<Entry> {
    incoming.sort_by_key(|entry| entry.line.time);
    let mut merged = VecDeque::with_capacity(existing.len() + incoming.len());
    let mut held = existing.into_iter().peekable();
    let mut added = incoming.into_iter().peekable();
    while let (Some(left), Some(right)) = (held.peek(), added.peek()) {
        if left.line.time <= right.line.time {
            if let Some(entry) = held.next() {
                merged.push_back(entry);
            }
        } else if let Some(entry) = added.next() {
            merged.push_back(entry);
        }
    }
    merged.extend(held);
    merged.extend(added);
    merged
}
