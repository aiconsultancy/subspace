//! Notification summaries for mentions and thread replies.

use crate::fleet::Roster;
use crate::markup::{Mentions, Ref, refs};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use chrono::{DateTime, Utc};
use subspace_client_irc::{BufferKey, Line, Target, ThreadRoots};

use crate::state::{Buffer, Entry, IrcState, is_message};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct Key {
    pub buffer: BufferKey,
    pub root: String,
}

#[derive(Clone)]
pub(crate) struct Summary {
    pub key: Key,
    pub author: String,
    pub subject: String,
    pub preview: String,
    pub preview_seq: i64,
    pub time: DateTime<Utc>,
    pub mentions: bool,
    pub replies: bool,
    unread: Vec<(i64, bool)>,
}

impl Summary {
    pub(crate) fn unread(&self) -> usize {
        self.unread.len()
    }

    pub(crate) fn mentions_count(&self) -> usize {
        self.unread.iter().filter(|(_, mention)| *mention).count()
    }

    pub(crate) fn unread_mention(&self) -> bool {
        self.unread.iter().any(|(_, mention)| *mention)
    }
}

/// The most recent summaries for each current buffer. Read state is kept
/// separately from the IRC channel's read marker for the lifetime of the hub.
#[derive(Default)]
pub(crate) struct Inbox {
    channels: HashMap<BufferKey, Channel>,
}

#[derive(Default)]
struct Channel {
    stamp: Option<(usize, i64, i64, usize)>,
    unread: HashSet<i64>,
    read: HashSet<i64>,
    /// The first own message in a known thread, by root or own message ID.
    participated: HashMap<String, (DateTime<Utc>, i64)>,
    summaries: Vec<Rc<Summary>>,
    managed: RefCell<Option<Projection>>,
}

struct Projection {
    roster: Rc<Roster>,
    nick: Option<String>,
    rows: Vec<Rc<Summary>>,
}

impl Inbox {
    pub(crate) fn refresh(&mut self, state: &IrcState) {
        self.channels
            .retain(|buffer, _| state.buffer(buffer).is_some() && !state.is_retired(buffer));
        for (key, buffer) in state.buffers() {
            if matches!(key.target, Target::Channel(_)) && !state.is_retired(key) {
                self.channels
                    .entry(key.clone())
                    .or_default()
                    .refresh(key, buffer);
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn summaries(&self) -> Vec<Rc<Summary>> {
        self.summaries_for(|_| true)
    }

    #[cfg(test)]
    pub(crate) fn summaries_for(&self, include: impl Fn(&BufferKey) -> bool) -> Vec<Rc<Summary>> {
        let mut rows: Vec<_> = self
            .rows()
            .filter(|row| include(&row.key.buffer))
            .cloned()
            .collect();
        Self::sort(&mut rows);
        rows
    }

    pub(crate) fn sort(rows: &mut [Rc<Summary>]) {
        rows.sort_by(|a, b| {
            b.time
                .cmp(&a.time)
                .then(a.key.buffer.network.0.cmp(&b.key.buffer.network.0))
                .then(a.key.root.cmp(&b.key.root))
        });
    }

    #[cfg(test)]
    pub(crate) fn unread(&self) -> (usize, bool) {
        self.unread_for(|_| true)
    }

    #[cfg(test)]
    pub(crate) fn unread_for(&self, include: impl Fn(&BufferKey) -> bool) -> (usize, bool) {
        self.rows()
            .filter(|row| include(&row.key.buffer))
            .fold((0, false), |(count, at), row| {
                (count + row.unread(), at || row.unread_mention())
            })
    }

    pub(crate) fn read(&mut self, key: Option<&Key>) {
        if let Some(key) = key {
            if let Some(channel) = self.channels.get_mut(&key.buffer) {
                channel.read(Some(key));
            }
        } else {
            self.channels
                .values_mut()
                .for_each(|channel| channel.read(None));
        }
    }

    pub(crate) fn read_buffer(&mut self, key: &BufferKey) {
        if let Some(channel) = self.channels.get_mut(key) {
            channel.read(None);
        }
    }

    // Rebuild only on transcript, read, nick or roster changes. Filter individual
    // events before grouping so a routine reply cannot hide a human mention.
    pub(crate) fn projected(
        &self,
        key: &BufferKey,
        buffer: &Buffer,
        managed: Option<(Rc<Roster>, Option<&str>)>,
    ) -> Vec<Rc<Summary>> {
        let Some(channel) = self.channels.get(key) else {
            return Vec::new();
        };
        let Some((roster, nick)) = managed else {
            return channel.summaries.clone();
        };
        let mut cache = channel.managed.borrow_mut();
        if let Some(view) = cache.as_ref()
            && Rc::ptr_eq(&view.roster, &roster)
            && view.nick.as_deref() == nick
        {
            return view.rows.clone();
        }
        let rows: Vec<_> = summaries(
            key,
            buffer,
            &channel.unread,
            &mut channel.participated.clone(),
            Some((&roster, nick)),
        )
        .into_values()
        .map(Rc::new)
        .collect();
        *cache = Some(Projection {
            roster,
            nick: nick.map(str::to_owned),
            rows: rows.clone(),
        });
        rows
    }

    #[cfg(test)]
    pub(crate) fn rows(&self) -> impl Iterator<Item = &Rc<Summary>> {
        self.channels
            .values()
            .flat_map(|channel| &channel.summaries)
    }
}

impl Channel {
    fn refresh(&mut self, key: &BufferKey, buffer: &Buffer) {
        let Some((first, last)) = buffer.entries.front().zip(buffer.entries.back()) else {
            *self = Self::default();
            return;
        };
        let stamp = (
            buffer.entries.len(),
            first.seq,
            last.seq,
            buffer.folded.len(),
        );
        if self.stamp == Some(stamp) {
            return;
        }
        self.stamp = Some(stamp);
        self.managed.take();
        let loaded: HashSet<_> = buffer.entries.iter().map(|entry| entry.seq).collect();
        self.read.retain(|seq| loaded.contains(seq));
        self.unread.retain(|seq| loaded.contains(seq));
        self.unread
            .extend(buffer.unread_entries.difference(&self.read).copied());
        self.summaries = summaries(key, buffer, &self.unread, &mut self.participated, None)
            .into_values()
            .map(Rc::new)
            .collect();
    }

    fn read(&mut self, key: Option<&Key>) {
        if key.is_none() {
            self.read.extend(self.unread.drain());
        }
        // A direct reply can precede its parent in server time. Its ID is
        // then present only in the managed view. Drain both views together.
        let managed = self
            .managed
            .get_mut()
            .iter_mut()
            .flat_map(|view| &mut view.rows);
        for row in self.summaries.iter_mut().chain(managed) {
            if row.unread.is_empty() || key.is_some_and(|key| *key != row.key) {
                continue;
            }
            let row = Rc::make_mut(row);
            for (seq, _) in row.unread.drain(..) {
                self.read.insert(seq);
                self.unread.remove(&seq);
            }
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Activity {
    pub(crate) reply: bool,
    mention: bool,
}

/// A fleet operator can own a broadcast. Its automatic replies belong in
/// the transcript. Officers raise action through the request feed instead.
pub(crate) fn directed(
    roster: &Roster,
    nick: Option<&str>,
    line: &Line,
    highlight: bool,
    reply: bool,
) -> Option<Activity> {
    if !highlight && !reply {
        return None;
    }
    if line
        .from
        .as_deref()
        .is_some_and(|from| roster.verified(from, line.account.as_deref()).is_some())
    {
        return None;
    }
    // A keyword highlight alone does not address the reader.
    let mention = highlight
        && nick.is_none_or(|nick| {
            let text = subspace_client_irc::format::strip(&line.text);
            refs(&text, &Mentions::new([nick]))
                .iter()
                .any(|(_, target)| matches!(target, Ref::Nick(_)))
        });
    (mention || reply).then_some(Activity { reply, mention })
}

fn summaries(
    key: &BufferKey,
    buffer: &Buffer,
    unread: &HashSet<i64>,
    participated: &mut HashMap<String, (DateTime<Utc>, i64)>,
    managed: Option<(&Roster, Option<&str>)>,
) -> HashMap<String, Summary> {
    let entries = buffer
        .entries
        .iter()
        .filter(|entry| is_message(entry.line.kind));
    let roots = ThreadRoots::new(key, entries.clone().map(|entry| &entry.line));
    let original: HashMap<_, _> = entries
        .clone()
        .filter_map(|entry| Some((entry.line.id.as_deref()?, entry)))
        .collect();
    let recent = entries.filter_map(|entry| {
        let root = roots.root(&entry.line)?;
        // Around and reconnect history can be inserted with newer sequence numbers.
        let order = (entry.line.time, entry.seq);
        if entry.line.own {
            for id in std::iter::once(root).chain(entry.line.id.as_deref()) {
                let first = participated.entry(id.to_owned()).or_insert(order);
                *first = (*first).min(order);
            }
            return None;
        }
        if buffer.folded.contains(&entry.seq) {
            return None;
        }
        if let Some((roster, nick)) = managed {
            let direct = entry
                .line
                .reply_to
                .as_deref()
                .and_then(|id| original.get(id))
                .is_some_and(|parent| parent.line.own);
            let activity = directed(roster, nick, &entry.line, entry.highlight, direct)?;
            return Some((root, entry, activity));
        }
        let reply = entry.line.reply_to.is_some()
            && participated.get(root).is_some_and(|first| *first < order);
        (entry.highlight || reply).then_some((
            root,
            entry,
            Activity {
                reply,
                mention: entry.highlight,
            },
        ))
    });
    collect_summaries(key, &original, recent, unread)
}

fn collect_summaries<'a>(
    key: &BufferKey,
    original: &HashMap<&str, &'a Entry>,
    activity: impl Iterator<Item = (&'a str, &'a Entry, Activity)>,
    unread: &HashSet<i64>,
) -> HashMap<String, Summary> {
    let mut rows = HashMap::new();
    for (root, entry, item) in activity {
        let original = original.get(root).copied().unwrap_or(entry);
        let row = rows
            .entry(root.to_owned())
            .or_insert_with(|| summary(key, root, original, entry));
        apply_activity(row, entry, item, unread.contains(&entry.seq));
    }
    rows
}

fn apply_activity(row: &mut Summary, entry: &Entry, activity: Activity, unread: bool) {
    let excerpt = excerpt(entry);
    let line = &entry.line;
    record_activity(
        row,
        entry,
        (excerpt, line.from.clone().unwrap_or_default()),
        activity,
        unread,
    );
}

fn record_activity(
    row: &mut Summary,
    entry: &Entry,
    (preview, author): (String, String),
    activity: Activity,
    unread: bool,
) {
    if entry.line.time >= row.time {
        row.preview = preview;
        row.preview_seq = entry.seq;
        row.author = author;
        row.time = entry.line.time;
    }
    row.mentions |= activity.mention;
    row.replies |= activity.reply;
    if unread {
        row.unread.push((entry.seq, activity.mention));
    }
}

fn summary(buffer: &BufferKey, root: &str, original: &Entry, entry: &Entry) -> Summary {
    Summary {
        key: Key {
            buffer: buffer.clone(),
            root: root.to_owned(),
        },
        author: String::new(),
        subject: excerpt(original),
        preview: String::new(),
        preview_seq: entry.seq,
        time: entry.line.time,
        mentions: false,
        replies: false,
        unread: Vec::new(),
    }
}

fn excerpt(entry: &Entry) -> String {
    let text = subspace_client_irc::format::strip(&entry.line.text);
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}
