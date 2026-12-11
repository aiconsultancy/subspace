//! The people a surface's composers can mention, read off the app thread
//! once per source on the first `@`.

use std::sync::Arc;

use gpui_kit::{Context, Task};

use super::Person;

/// Reads who can be mentioned, off the app thread; none when it fails.
pub type PeopleRead = Arc<dyn Fn() -> Option<Vec<Person>> + Send + Sync>;

enum PeopleState {
    Unread,
    Reading,
    Read(Arc<[Person]>),
    Failed,
}

/// The people for one source, such as a project. An owner keeps one per
/// surface and points it at the current source with [`Self::set_source`].
pub struct MentionPeople {
    key: Option<String>,
    read: Option<PeopleRead>,
    state: PeopleState,
    /// The read in flight; dropping it cancels the read.
    task: Option<Task<()>>,
}

impl Default for MentionPeople {
    fn default() -> Self {
        Self {
            key: None,
            read: None,
            state: PeopleState::Unread,
            task: None,
        }
    }
}

impl MentionPeople {
    /// Reads people with `read` for `key`. Another key forgets the people
    /// read before; the same key retries a failed read.
    pub fn set_source(&mut self, key: &str, read: PeopleRead, cx: &mut Context<Self>) {
        let same = self.key.as_deref() == Some(key);
        self.read = Some(read);
        if same && !matches!(self.state, PeopleState::Failed) {
            return;
        }
        self.key = Some(key.to_owned());
        self.state = PeopleState::Unread;
        self.task = None;
        cx.notify();
    }

    /// Forgets the source and the people, as when the account changes.
    pub fn clear(&mut self, cx: &mut Context<Self>) {
        self.key = None;
        self.read = None;
        self.state = PeopleState::Unread;
        self.task = None;
        cx.notify();
    }

    /// The people read so far, starting the read on first use.
    pub(super) fn wanted(&mut self, cx: &mut Context<Self>) -> Option<Arc<[Person]>> {
        match &self.state {
            PeopleState::Read(people) => return Some(people.clone()),
            PeopleState::Reading | PeopleState::Failed => return None,
            PeopleState::Unread => {}
        }
        let read = self.read.clone()?;
        let key = self.key.clone();
        let executor = cx.background_executor().clone();
        self.state = PeopleState::Reading;
        self.task = Some(cx.spawn(async move |this, cx| {
            let people = executor.spawn(async move { read() }).await;
            _ = this.update(cx, |this, cx| {
                if this.key == key {
                    this.task = None;
                    this.state = people.map_or(PeopleState::Failed, |people| {
                        PeopleState::Read(people.into())
                    });
                    cx.notify();
                }
            });
        }));
        None
    }
}
