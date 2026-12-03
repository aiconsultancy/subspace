//! The composer's attachment tray: up to [`MAX_ITEMS`] files wait above the
//! message input as thumbnails, Enter uploads them all in tray order and
//! then sends the text with every reference. Any failed upload sends
//! nothing to IRC and keeps the tray for a retry.
mod delivery;
mod follow;
mod owner;
mod recovery;
mod send;
mod source;
mod view;
pub(crate) use delivery::submit;
pub(crate) use follow::{dismiss, follow};
pub(crate) use owner::Owner;
pub(crate) use recovery::check;
pub(crate) use source::pick;
pub(crate) use source::{ingest, paths};
pub(crate) use view::{VISIBILITY, editor};

use super::intake::Preview;
use gpui_kit::{AnyWindowHandle, Context, Window};
use subspace_api_client::chat_uploads::{Upload, UploadDraft, UploadError};
use subspace_framework::dashboard::chat_input::attachments::AttachmentBudget;

/// Why the tray waits: a file is still being read.
pub(crate) const PREPARING: &str = "Wait for the attachments to be ready.";
/// Attachments one message can carry.
pub(crate) const MAX_ITEMS: usize = 10;
/// The total size of one message's attachments: the one-upload limit,
/// 25,000,000 bytes (decimal 25 MB), shared by every file in the tray.
pub(crate) const TOTAL_BYTES: usize = subspace_api_client::chat_uploads::MAX_BYTES;
/// Shown when a file would pass the count or total size limit.
pub(crate) const LIMIT_NOTICE: &str = "Attach up to 10 files, 25 MB in total, per message.";

/// The tray of one conversation's composer.
#[derive(Default)]
pub(crate) struct Tray {
    /// Keeps uploads' session demand alive while the tray holds anything.
    lease: Option<std::sync::Arc<()>>,
    pub(crate) items: Vec<Item>,
    pub(crate) phase: Phase,
    /// The last limit notice, until the tray changes again.
    pub(crate) notice: Option<&'static str>,
    next: usize,
}

/// One attachment in the tray, with an identity stable for its lifetime.
pub(crate) struct Item {
    pub(crate) id: usize,
    pub(crate) state: ItemState,
    /// Composer text moved into this attachment by "Attach draft as Markdown".
    pub(crate) origin: Option<String>,
}

pub(crate) enum ItemState {
    /// Being read; once read it waits here until every earlier file is
    /// settled, so the total is checked in tray order.
    Preparing(Option<Box<Pending>>),
    Ready(Box<Pending>),
    Failed(UploadError),
}

/// A prepared file and its upload, once made.
pub(crate) struct Pending {
    scope: Option<super::session::Scope>,
    pub(crate) draft: UploadDraft,
    pub(crate) preview: Preview,
    pub(crate) uploaded: Option<Upload>,
    pub(crate) busy: bool,
    /// The upload may have completed: "Check upload" decides.
    pub(crate) uncertain: bool,
    pub(crate) error: Option<UploadError>,
}

/// Where the tray's send is.
#[derive(Default)]
pub(crate) enum Phase {
    #[default]
    Idle,
    /// Uploading in tray order; `text` goes with the references.
    Uploading { text: String },
    /// The send failed and the editor has since changed. Keep the original
    /// text with its attachments until the user can restore it.
    Recovery { text: String },
    /// The lines went to the runtime as one `SendAllTogether`, `id`.
    /// Once the runtime accepts them, the tray clears when every key
    /// echoes, or on Dismiss; a refusal returns the tray to `Idle` with the
    /// draft. Nothing is ever sent again from here.
    Queued {
        text: String,
        echo: Echo,
        window: AnyWindowHandle,
        id: u64,
        delivery: Delivery,
    },
}

pub(crate) struct Echo {
    /// A matching echo must arrive after this local message sequence.
    after: i64,
    body: String,
}

impl Echo {
    fn expected(buffer: Option<&crate::state::Buffer>, lines: &[String]) -> Self {
        let after = buffer
            .and_then(|held| held.entries.iter().map(|entry| entry.seq).max())
            .unwrap_or(-1);
        let mut body = lines.join("\n");
        if body.starts_with("//") {
            body.remove(0);
        }
        Self { after, body }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Delivery {
    Pending,
    Written,
    Unknown,
}

impl Pending {
    /// Drops the upload and its session, keeping the file, so the next
    /// explicit send uploads it again. The new upload takes a new ID: the
    /// old one may stay taken by an expired or deleted upload.
    fn forget_upload(&mut self) {
        self.uploaded = None;
        self.scope = None;
        self.draft = self.draft.renewed();
    }
}

impl Tray {
    pub(crate) fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub(crate) fn idle(&self) -> bool {
        matches!(self.phase, Phase::Idle)
    }

    pub(crate) fn retained_text(&self) -> Option<&str> {
        match &self.phase {
            Phase::Idle => None,
            Phase::Uploading { text } | Phase::Recovery { text } | Phase::Queued { text, .. } => {
                Some(text)
            }
        }
    }

    fn can_recover(&self) -> bool {
        matches!(&self.phase, Phase::Recovery { .. }) || self.delivery_unknown()
    }

    /// The runtime wrote the entire message; only its own echo is pending.
    pub(crate) fn awaiting_echo(&self) -> bool {
        matches!(
            self.phase,
            Phase::Queued {
                delivery: Delivery::Written,
                ..
            }
        )
    }

    pub(crate) fn delivery_unknown(&self) -> bool {
        matches!(
            self.phase,
            Phase::Queued {
                delivery: Delivery::Unknown,
                ..
            }
        )
    }

    /// Bytes the admitted files hold.
    fn bytes(&self) -> usize {
        self.items
            .iter()
            .map(|item| match &item.state {
                ItemState::Ready(p) => p.draft.bytes().len(),
                _ => 0,
            })
            .sum()
    }

    /// What a paste may still add.
    pub(crate) fn budget(&self) -> AttachmentBudget {
        AttachmentBudget::new(
            MAX_ITEMS.saturating_sub(self.items.len()),
            TOTAL_BYTES.saturating_sub(self.bytes()),
        )
        .with_image_limit(subspace_api_client::chat_uploads::MAX_BYTES)
    }

    /// A new item, if the count allows one.
    fn push(&mut self, state: ItemState, origin: Option<String>) -> Option<usize> {
        if self.items.len() >= MAX_ITEMS {
            self.notice = Some(LIMIT_NOTICE);
            return None;
        }
        let id = self.next;
        self.next += 1;
        self.items.push(Item { id, state, origin });
        Some(id)
    }

    pub(crate) fn pending_mut(&mut self, id: &str) -> Option<&mut Pending> {
        self.items
            .iter_mut()
            .find_map(|item| match &mut item.state {
                ItemState::Ready(p) if p.draft.id() == id => Some(p.as_mut()),
                _ => None,
            })
    }

    /// An empty tray needs no session and has nothing to send.
    fn settle(&mut self) {
        if self.items.is_empty() {
            self.lease = None;
            self.phase = Phase::Idle;
        }
    }

    /// Whether `draft` fits the total size limit beside what is there.
    fn fits(&self, draft: &UploadDraft) -> bool {
        self.bytes().saturating_add(draft.bytes().len()) <= TOTAL_BYTES
    }

    /// Admits read files in tray order: each takes its place while the
    /// total allows, otherwise it leaves with the limit notice. A file still
    /// being read holds back every file after it.
    fn admit(&mut self) {
        let mut at = 0;
        while at < self.items.len() {
            let used = self.bytes();
            match &mut self.items[at].state {
                ItemState::Preparing(None) => return,
                ItemState::Preparing(slot @ Some(_)) => {
                    let len = slot.as_ref().map_or(0, |p| p.draft.bytes().len());
                    if used.saturating_add(len) > TOTAL_BYTES {
                        self.items.remove(at);
                        self.notice = Some(LIMIT_NOTICE);
                        continue;
                    }
                    if let Some(p) = slot.take() {
                        self.items[at].state = ItemState::Ready(p);
                    }
                }
                _ => {}
            }
            at += 1;
        }
    }
}

fn pending(draft: UploadDraft, preview: Preview) -> Box<Pending> {
    Box::new(Pending {
        scope: None,
        draft,
        preview,
        uploaded: None,
        busy: false,
        uncertain: false,
        error: None,
    })
}

/// "Attach draft as Markdown": the composer's text becomes a Markdown attachment
/// in the tray, and the composer clears.
pub(crate) fn text<O: Owner>(this: &mut O, window: &mut Window, cx: &mut Context<O>) {
    let text = this.input().read(cx).text(cx);
    if text.trim().is_empty() || !this.tray().idle() {
        return;
    }
    // The total is checked in tray order, so wait for earlier files.
    let preparing = this
        .tray()
        .items
        .iter()
        .any(|item| matches!(item.state, ItemState::Preparing(_)));
    if preparing {
        error(this, PREPARING, cx);
        return;
    }
    let state = match UploadDraft::new(
        "message.md".into(),
        "text/markdown".into(),
        text.as_bytes().to_vec(),
    ) {
        Ok(draft) if this.tray().fits(&draft) => {
            ItemState::Ready(pending(draft, Preview::Text(text.clone())))
        }
        Ok(_) => {
            this.tray_mut().notice = Some(LIMIT_NOTICE);
            changed(this, cx);
            return;
        }
        Err(e) => ItemState::Failed(e),
    };
    hold(this, cx);
    if this.tray_mut().push(state, Some(text)).is_some() {
        this.input().update(cx, |input, cx| input.clear(window, cx));
    }
    changed(this, cx);
}

/// × on a thumbnail. Text moved out of the composer goes back when the
/// composer holds nothing but blanks.
pub(crate) fn remove<O: Owner>(this: &mut O, id: usize, window: &mut Window, cx: &mut Context<O>) {
    if !this.tray().idle() {
        return;
    }
    let Some(at) = this.tray().items.iter().position(|item| item.id == id) else {
        return;
    };
    let item = this.tray_mut().items.remove(at);
    this.tray_mut().notice = None;
    this.tray_mut().admit();
    if let Some(origin) = item.origin
        && this.input().read(cx).text(cx).trim().is_empty()
    {
        this.input()
            .update(cx, |input, cx| input.set_text(&origin, window, cx));
    }
    changed(this, cx);
}

/// Takes the uploads session's demand while the tray holds anything.
fn hold<O: Owner>(this: &mut O, cx: &mut Context<O>) {
    if this.tray().lease.is_none() {
        let lease = this.hub().update(cx, |hub, _| hub.uploads.demand.hold());
        this.tray_mut().lease = Some(lease);
    }
}

/// Keeps the composer in step with the tray: an empty draft sends while
/// the tray has files, and a paste may only add what is left.
pub(crate) fn changed<O: Owner>(this: &mut O, cx: &mut Context<O>) {
    this.tray_mut().settle();
    let submit_empty = !this.tray().is_empty();
    let budget = this.tray().budget();
    this.input().update(cx, |input, cx| {
        input.set_submit_empty(submit_empty, cx);
        input.set_attachment_budget(budget, cx);
    });
    this.revalidate(cx);
    cx.notify();
}

fn error<O: Owner>(this: &mut O, message: &str, cx: &mut Context<O>) {
    this.input()
        .update(cx, |input, cx| input.set_error(message.to_owned(), cx));
    cx.notify();
}
