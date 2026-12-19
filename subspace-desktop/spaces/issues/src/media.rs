mod cache;
pub(crate) mod files;
pub(crate) mod intake;
pub(crate) mod plugin;
mod requests;
#[cfg(test)]
mod tests;
pub(crate) mod text;
pub(crate) mod view;
mod viewer;

use crate::Issues;
use gpui_kit::{App, Context, FocusHandle, RenderImage, ScrollAnchor};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
use subspace_api_client::{
    hub::{HubSnapshot, IssueStatus, ScopeGeneration},
    model::IssueMedia,
};
use subspace_framework::dashboard::media::PreviewRequests;

const MEMORY_LIMIT: usize = 128 * 1024 * 1024;
pub(crate) const VIEWER_CONTEXT: &str = "IssueImageViewer";
gpui_kit::actions!(
    issue_media,
    [
        PreviousImage,
        NextImage,
        CloseImage,
        NextImageControl,
        PreviousImageControl
    ]
);

pub(crate) fn bind_keys(cx: &mut gpui_kit::App) {
    cx.bind_keys([
        gpui_kit::KeyBinding::new("left", PreviousImage, Some(VIEWER_CONTEXT)),
        gpui_kit::KeyBinding::new("right", NextImage, Some(VIEWER_CONTEXT)),
        gpui_kit::KeyBinding::new("escape", CloseImage, Some(VIEWER_CONTEXT)),
        gpui_kit::KeyBinding::new("tab", NextImageControl, Some(VIEWER_CONTEXT)),
        gpui_kit::KeyBinding::new("shift-tab", PreviousImageControl, Some(VIEWER_CONTEXT)),
    ]);
}

#[derive(Clone)]
enum Preview {
    Loading,
    Ready(Arc<RenderImage>),
    Failed,
    TooLarge,
    Evicted,
}

pub(crate) struct MediaView {
    cache: cache::Cache<PreviewKey, Preview>,
    /// Keys whose full-resolution upgrade either succeeded (`true`) or failed
    /// (`false`, preventing retry loops while preserving a ready thumbnail).
    full_res: HashMap<PreviewKey, bool>,
    tasks: PreviewRequests<PreviewKey>,
    scope: Option<ScopeGeneration>,
    issue: String,
    revision: Option<u64>,
    viewer: Option<viewer::Viewer>,
    /// The attachment panel beside the issue page.
    text: Option<text::TextViewer>,
    removed_attachments_open: bool,
    anchors: HashMap<String, ScrollAnchor>,
    focus: HashMap<String, FocusHandle>,
    evidence_focus: HashMap<String, FocusHandle>,
}
impl Default for MediaView {
    fn default() -> Self {
        Self {
            cache: cache::Cache::new(MEMORY_LIMIT, Preview::Evicted),
            full_res: HashMap::new(),
            tasks: PreviewRequests::default(),
            scope: None,
            issue: String::new(),
            revision: None,
            viewer: None,
            text: None,
            removed_attachments_open: false,
            anchors: HashMap::new(),
            focus: HashMap::new(),
            evidence_focus: HashMap::new(),
        }
    }
}
#[derive(Clone, PartialEq, Eq, Hash)]
enum PreviewOwner {
    Issue,
    EvidenceEntry(String),
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct PreviewKey {
    owner: PreviewOwner,
    media: String,
    sha256: String,
}

fn key(media: &IssueMedia) -> PreviewKey {
    PreviewKey {
        owner: media.evidence_entry().map_or(PreviewOwner::Issue, |entry| {
            PreviewOwner::EvidenceEntry(entry.to_owned())
        }),
        media: media.media_id.clone(),
        sha256: media.sha256.clone(),
    }
}

impl MediaView {
    pub(crate) fn retain_evidence_previews<'a>(
        &mut self,
        media: impl Iterator<Item = &'a IssueMedia>,
        cx: &mut App,
    ) {
        let current: HashSet<_> = media.map(key).collect();
        let keep = |id: &PreviewKey| id.owner == PreviewOwner::Issue || current.contains(id);
        self.tasks.retain(keep);
        self.full_res.retain(|id, _| keep(id));
        let dropped = self.cache.retain(|id, _, _| keep(id));
        retire_previews(dropped, cx);
    }

    /// Whether the attachment panel is open beside the issue page.
    pub(crate) fn text_open(&self) -> bool {
        self.text.is_some()
    }

    fn open_issue(&mut self, issue: &str, cx: &mut App) {
        self.close_issue(cx);
        self.issue = issue.into();
        let dropped = self.cache.open(issue);
        retire_previews(dropped, cx);
        let evicted = self
            .cache
            .retain(|_, owner, preview| owner != issue || !matches!(preview, Preview::Evicted));
        retire_previews(evicted, cx);
        self.full_res.retain(|id, succeeded| {
            *succeeded && matches!(self.cache.peek(id), Some(Preview::Ready(_)))
        });
    }

    /// Closes open attachment panels and cancels in-flight fetches when leaving
    /// the Space, while keeping decoded previews cached for fast return.
    pub(crate) fn hide_panels(&mut self, cx: &mut App) {
        self.removed_attachments_open = false;
        for id in self.tasks.keys() {
            if matches!(self.cache.peek(id), Some(Preview::Loading))
                && let Some(removed) = self.cache.remove(id)
            {
                self.full_res.remove(id);
                retire_previews(std::iter::once(removed), cx);
            }
        }
        self.tasks.clear();
        self.full_res.retain(|_, succeeded| *succeeded);
        self.viewer = None;
        self.text = None;
        self.anchors.clear();
        self.focus.clear();
        self.evidence_focus.clear();
    }

    pub(crate) fn close_issue(&mut self, cx: &mut App) {
        self.removed_attachments_open = false;
        for id in self.tasks.keys() {
            if let Some(removed) = self.cache.remove(id) {
                self.full_res.remove(id);
                retire_previews(std::iter::once(removed), cx);
            }
        }
        self.tasks.clear();
        self.viewer = None;
        self.text = None;
        self.anchors.clear();
        self.focus.clear();
        self.evidence_focus.clear();
        self.issue.clear();
        self.revision = None;
    }

    fn follow_revision(&mut self, issue: &str, revision: u64, cx: &mut App) {
        if self.revision == Some(revision) {
            return;
        }
        let dropped = self.cache.retain(|_, owner, preview| {
            owner != issue || !matches!(preview, Preview::Failed | Preview::Loading)
        });
        retire_previews(dropped, cx);
        self.tasks.clear();
        self.revision = Some(revision);
    }

    pub(crate) fn is_open(&self) -> bool {
        self.viewer.is_some()
    }
    pub(crate) fn clear(&mut self, cx: &mut App) {
        self.close_issue(cx);
        let dropped = self.cache.clear();
        self.full_res.clear();
        retire_previews(dropped, cx);
        self.scope = None;
    }
}

fn retire_previews(previews: impl IntoIterator<Item = Preview>, cx: &mut App) {
    for preview in previews {
        if let Preview::Ready(image) = preview {
            // Drop the atlas entry once the updating window has returned to the App.
            cx.defer(move |cx| cx.drop_image(image, None));
        }
    }
}

// qual:allow(coupling, oi) reason: "The board owns image scope, task cancellation and the in-memory render cache at this seam."
impl Issues {
    pub(crate) fn follow_media(&mut self, snapshot: &HubSnapshot, cx: &mut Context<Self>) {
        if matches!(
            snapshot.status(),
            subspace_api_client::hub::HubStatus::Error(
                subspace_api_client::hub::ReadError::SignInNeeded
                    | subspace_api_client::hub::ReadError::Forbidden
            ) | subspace_api_client::hub::HubStatus::Stopped
        ) {
            self.media.clear(cx);
            return;
        }
        if self.media.scope != Some(snapshot.generation()) {
            self.media.clear(cx);
        }
        self.media.scope = Some(snapshot.generation());
        let Some(issue) = snapshot.issue() else {
            self.media.close_issue(cx);
            return;
        };
        if !matches!(
            issue.status(),
            IssueStatus::Loaded
                | IssueStatus::Loading
                | IssueStatus::Error(subspace_api_client::hub::ReadError::Network)
        ) {
            self.media.clear(cx);
            return;
        }
        if self.media.issue != issue.identifier() {
            self.media.open_issue(issue.identifier(), cx);
        }
        self.media
            .follow_revision(issue.identifier(), snapshot.issue_revision(), cx);
        if *issue.status() == IssueStatus::Loaded {
            self.read_image_anchor();
            self.media_anchors(snapshot, cx);
            self.evidence_tile_focus(cx);
            self.load_media_lists(issue);
            self.follow_viewer(issue);
            self.ensure_viewer_image(cx);
            self.read_text(cx);
        }
    }

    pub(crate) fn clear_evidence_previews(&mut self, cx: &mut App) {
        self.media.retain_evidence_previews(std::iter::empty(), cx);
    }

    fn evidence_tile_focus(&mut self, cx: &Context<Self>) {
        let ids: HashSet<_> = self.issue_evidence_focus_ids().map(str::to_owned).collect();
        self.media.evidence_focus.retain(|id, _| ids.contains(id));
        for id in ids {
            self.media
                .evidence_focus
                .entry(id)
                .or_insert_with(|| cx.focus_handle());
        }
    }

    fn load_media_lists(&self, issue: &subspace_api_client::hub::IssueSnapshot) {
        let Some(hub) = &self.hub else {
            return;
        };
        if issue.images().is_idle() {
            _ = hub.load_images(None);
        }
        if issue.files().is_idle() {
            _ = hub.load_attachments();
        }
        if issue.files().recovery.is_idle()
            && hub.service() == subspace_api_client::Backend::Subspace
        {
            _ = hub.load_removed_attachments(false);
        }
    }

    fn media_anchors(&mut self, snapshot: &HubSnapshot, cx: &Context<Self>) {
        let Some(issue) = snapshot.issue() else {
            return;
        };
        let media = issue
            .files()
            .items()
            .iter()
            .chain(
                issue
                    .timeline()
                    .page()
                    .into_iter()
                    .flat_map(|page| page.items.iter())
                    .filter_map(|entry| entry.comment.as_ref())
                    .flat_map(|comment| comment.media.iter()),
            )
            .chain(
                issue
                    .timeline()
                    .projected()
                    .iter()
                    .flat_map(|comment| &comment.media),
            )
            .chain(issue.images().items().iter().map(|image| &image.media));
        for item in media {
            self.media
                .focus
                .entry(format!("panel:{}", item.media_id))
                .or_insert_with(|| cx.focus_handle());
            self.media
                .focus
                .entry(item.media_id.clone())
                .or_insert_with(|| cx.focus_handle());
            self.media
                .anchors
                .entry(item.media_id.clone())
                .or_insert_with(|| ScrollAnchor::for_handle(self.issue_view.scroll.clone()));
        }
    }
}
