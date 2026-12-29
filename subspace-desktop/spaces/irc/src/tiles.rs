//! First mentions in a conversation feed the In play inspector and
//! determine where document previews appear. Issues and pull requests
//! stay inline even on first mention. Earlier history loaded later never
//! displaces a claim. A new tracker scope resets only issue claims.

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use subspace_api_client::documents::DocumentLink;
use subspace_client_irc::BufferKey;

use crate::markup::Ref;

/// Room for titles, branch names and the hover cards' metadata.
const HOVER_WIDTH_REM: f32 = 400. / subspace_framework::dashboard::density::REFERENCE_REM;

/// Move the shared edge another third of the way towards the text colour.
const EDGE_STEP: f32 = 0.35;

/// Use the same opaque surface and stronger outline for both kinds of
/// floating preview, including keyboard focus over a highlighted line.
pub(crate) fn hover_card(
    content: impl gpui_kit::IntoElement,
    tokens: &subspace_framework::dashboard::Tokens,
    cx: &gpui_kit::App,
) -> gpui_kit::Div {
    use gpui_kit::Styled as _;
    use subspace_framework::dashboard::reference_card::{self, Treatment};
    reference_card::frame(content, Treatment::Outline, tokens, cx)
        .w(gpui_kit::rems(HOVER_WIDTH_REM))
        .border_color(tokens.card_edge().blend(tokens.fg.opacity(EDGE_STEP)))
}

/// Render only document previews. The transcript reserves them for the
/// first mention, while the thread can be read independently.
pub(crate) fn documents(
    id: &str,
    refs: impl IntoIterator<Item = Ref>,
    context: &crate::transcript::RowContext,
) -> Option<gpui_kit::AnyElement> {
    let links = refs
        .into_iter()
        .filter_map(|found| match found {
            Ref::Document(link) => Some(link),
            _ => None,
        })
        .collect();
    let claim = context.claim.clone();
    subspace_api_client::documents::previews::row(id, links, move |link, window, cx| {
        claim(&Ref::Document(link.clone()), window, cx);
    })
}

/// A reference tracked by its stable identity.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) enum ReferenceKey {
    Issue(String),
    PullRequest(String),
    Document(DocumentLink),
}

impl ReferenceKey {
    /// The stable identity of `found`; `None` for channels and nicks.
    pub fn of(found: &Ref) -> Option<Self> {
        match found {
            Ref::Issue(identifier) => Some(Self::Issue(identifier.clone())),
            Ref::PullRequest(found) => Some(Self::PullRequest(found.key.clone())),
            Ref::Document(link) => Some(Self::Document(link.clone())),
            Ref::Channel(_) | Ref::Nick(_) | Ref::Decision(_) | Ref::Thread(..) => None,
        }
    }
}

/// The indexed references of a message, each once in reading order.
pub(crate) fn candidates(found: impl IntoIterator<Item = Ref>) -> Vec<Ref> {
    let mut seen = HashSet::new();
    found
        .into_iter()
        .filter(|found| ReferenceKey::of(found).is_some_and(|key| seen.insert(key)))
        .collect()
}

/// Which message, by local sequence, first named each reference in one
/// conversation, with where in that message it was named.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct FirstMentions(HashMap<ReferenceKey, (i64, usize)>);

impl FirstMentions {
    /// The rule: each reference of `messages`, read in order, that has no
    /// owner yet goes to the message that names it first. An owner is
    /// never replaced, but a message read again (as a new recognition reads
    /// every held message) gives its own claims their place among the
    /// references it names now, so a kept pull request and a newly
    /// recognised issue never share a place.
    pub fn claim<'a>(&mut self, messages: impl IntoIterator<Item = (i64, &'a [ReferenceKey])>) {
        for (seq, refs) in messages {
            for (at, found) in refs.iter().enumerate() {
                let claim = self.0.entry(found.clone()).or_insert((seq, at));
                if claim.0 == seq {
                    claim.1 = at;
                }
            }
        }
    }

    /// Whether message `seq` owns the claim for `found`.
    pub fn shows(&self, seq: i64, found: &ReferenceKey) -> bool {
        self.0.get(found).is_some_and(|(owner, _)| *owner == seq)
    }

    /// Lets go of every claim whose message `held` does not hold, so a
    /// later message may claim that reference: the owner was dropped by the line
    /// cap, folded into its request, or removed with its conversation. Only
    /// messages not yet read ever claim, so no message already drawn gains a claim.
    pub fn release(&mut self, held: &HashSet<i64>) {
        self.0.retain(|_, (seq, _)| held.contains(seq));
    }

    /// Lets go of every issue's claim, as a new issue recognition does, so
    /// issues are claimed again within the tracker scope now recognised and
    /// no identifier keeps a claim another scope made.
    pub fn release_issues(&mut self) {
        self.0
            .retain(|found, _| !matches!(found, ReferenceKey::Issue(_)));
    }

    /// Whether any claim's message is missing from `held`.
    fn outlives(&self, held: &HashSet<i64>) -> bool {
        self.0.values().any(|(seq, _)| !held.contains(seq))
    }

    /// Every indexed reference, in the order the conversation first
    /// showed them, message by message and within a message as it named
    /// them: what is in play in it, so a cap keeps the first named.
    #[cfg(test)]
    pub fn in_play(&self) -> Vec<ReferenceKey> {
        self.in_play_first(usize::MAX, |_| true)
    }

    /// The first `limit` of [`Self::in_play`], chosen before any is
    /// cloned or the rest are sorted.
    pub fn in_play_first(
        &self,
        limit: usize,
        include: impl Fn(&ReferenceKey) -> bool,
    ) -> Vec<ReferenceKey> {
        let mut owned: Vec<(&(i64, usize), &ReferenceKey)> = self
            .0
            .iter()
            .filter(|(found, _)| include(found))
            .map(|(found, claim)| (claim, found))
            .collect();
        if limit < owned.len() {
            owned.select_nth_unstable_by_key(limit, |(claim, _)| **claim);
            owned.truncate(limit);
        }
        owned.sort_unstable_by_key(|(claim, _)| **claim);
        owned.into_iter().map(|(_, found)| found.clone()).collect()
    }
}

/// One conversation's owners and the messages already read for them.
#[derive(Clone, Debug, Default)]
pub(crate) struct Tiles {
    owners: FirstMentions,
    /// Messages read under `recognition`.
    read: HashSet<i64>,
    /// The issue recognition the messages were read with.
    recognition: u64,
}

impl Tiles {
    /// Whether message `seq` owns the claim for `found`.
    pub fn shows(&self, seq: i64, found: &Ref) -> bool {
        ReferenceKey::of(found).is_some_and(|found| self.owners.shows(seq, &found))
    }

    /// The first `limit` of what is in play in the conversation; see
    /// [`FirstMentions::in_play_first`].
    pub fn in_play_first(
        &self,
        limit: usize,
        include: impl Fn(&ReferenceKey) -> bool,
    ) -> Vec<ReferenceKey> {
        self.owners.in_play_first(limit, include)
    }

    /// Whether any issue is in play in the conversation, without listing
    /// what is.
    pub fn has_issue_in_play(&self) -> bool {
        self.owners
            .0
            .keys()
            .any(|found| matches!(found, ReferenceKey::Issue(_)))
    }

    /// Of `messages`, those not yet read under `recognition`.
    pub fn unread(&self, messages: &[i64], recognition: u64) -> HashSet<i64> {
        let fresh = recognition != self.recognition;
        messages
            .iter()
            .copied()
            .filter(|seq| fresh || !self.read.contains(seq))
            .collect()
    }

    /// Whether reading `found` under `recognition`, with `held` the
    /// messages shown now, would change anything: something new to claim,
    /// a new recognition, or a message read or owning a claim that is no
    /// longer shown. Lets a sync with nothing new skip copying the owners.
    pub fn stale(
        &self,
        recognition: u64,
        held: &HashSet<i64>,
        found: &[(i64, Vec<ReferenceKey>)],
    ) -> bool {
        recognition != self.recognition
            || !found.is_empty()
            || self.read.iter().any(|seq| !held.contains(seq))
            || self.owners.outlives(held)
    }

    /// Records what the messages `found` name, in transcript order, under
    /// `recognition`. `held` is every message the conversation shows now:
    /// those no longer shown are forgotten as read and let go as owners.
    /// A new recognition lets go of every issue's claim, so the messages,
    /// all read again, claim issues within the new tracker scope.
    pub fn read(
        &mut self,
        recognition: u64,
        held: &HashSet<i64>,
        found: &[(i64, Vec<ReferenceKey>)],
    ) {
        if recognition != self.recognition {
            self.read.clear();
            self.owners.release_issues();
            self.recognition = recognition;
        }
        self.owners.release(held);
        self.owners
            .claim(found.iter().map(|(seq, refs)| (*seq, refs.as_slice())));
        self.read.extend(found.iter().map(|(seq, _)| *seq));
        self.read.retain(|seq| held.contains(seq));
    }
}

/// Every conversation's reference index for this session.
#[derive(Default)]
pub(crate) struct Sessions(HashMap<BufferKey, Rc<Tiles>>);

impl Sessions {
    /// `buffer`'s reference index as they stand.
    pub fn get(&self, buffer: &BufferKey) -> Rc<Tiles> {
        self.0.get(buffer).cloned().unwrap_or_default()
    }

    /// Reads `found` into `buffer`'s reference index; see [`Tiles::read`]. With
    /// nothing new it changes nothing and copies nothing.
    pub fn read(
        &mut self,
        buffer: &BufferKey,
        recognition: u64,
        (held, found): (&[i64], &[(i64, Vec<ReferenceKey>)]),
    ) -> Rc<Tiles> {
        let held: HashSet<i64> = held.iter().copied().collect();
        let tiles = self.0.entry(buffer.clone()).or_default();
        if tiles.stale(recognition, &held, found) {
            Rc::make_mut(tiles).read(recognition, &held, found);
        }
        Rc::clone(tiles)
    }

    /// Forgets `buffer`'s reference index, as when the conversation is removed: if it
    /// is joined again, its messages claim afresh.
    pub fn forget(&mut self, buffer: &BufferKey) {
        self.0.remove(buffer);
    }
}
