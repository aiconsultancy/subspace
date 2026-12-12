use gpui_kit::{
    AppContext as _, ClipboardEntry, ClipboardItem, Context, FocusHandle, PathPromptOptions,
};
use std::sync::Arc;
use subspace_api_client::issue_evidence::{
    MAX_ISSUE_EVIDENCE_IMAGE_BYTES, MAX_ISSUE_EVIDENCE_IMAGES,
};
use subspace_framework::dashboard::chat_input::attachments::{
    AttachmentBudget, AttachmentSource, IngestionBatch, clipboard_batch, path_batch,
};

use super::{
    super::dialog::{IssueEvidenceDraft, Submission},
    IssueEvidenceScreenshot, PreparedScreenshot,
};
use crate::{Issues, media::intake::ingest};

const IMAGE_REFUSAL: &str =
    "Choose PNG, JPEG, GIF or WebP screenshots up to 10 MiB and 4,096 px per side.";
const CAPACITY_REFUSAL: &str = "Keep at most 12 screenshots per evidence entry.";
const BYTE_BUDGET_REFUSAL: &str = "Too many screenshots are waiting. Retry or dismiss some first.";
const MAX_WAITING_SCREENSHOT_BYTES: usize =
    MAX_ISSUE_EVIDENCE_IMAGES * MAX_ISSUE_EVIDENCE_IMAGE_BYTES;

// qual:allow(coupling, oi) reason: "The evidence dialog owns native picker and clipboard intake and background preflight."
impl Issues {
    pub(in crate::issue_evidence) fn pick_issue_evidence_screenshots(
        origin: FocusHandle,
        cx: &mut Context<Self>,
    ) {
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Add screenshots".into()),
        });
        cx.spawn(async move |this, cx| {
            let Some(paths) = paths.await.ok().and_then(Result::ok).flatten() else {
                return;
            };
            _ = this.update(cx, |this, cx| {
                this.stage_picked_evidence_screenshots(&origin, path_batch(paths), cx);
            });
        })
        .detach();
    }

    fn stage_picked_evidence_screenshots(
        &mut self,
        origin: &FocusHandle,
        batch: IngestionBatch,
        cx: &mut Context<Self>,
    ) {
        if self
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .is_some_and(|dialog| &dialog.focus == origin)
        {
            self.stage_issue_evidence_screenshots(batch, cx);
        }
    }

    pub(in crate::issue_evidence) fn paste_issue_evidence(
        &mut self,
        item: &ClipboardItem,
        cx: &mut Context<Self>,
    ) -> bool {
        let batch = clipboard_batch(
            item,
            AttachmentBudget::new(MAX_ISSUE_EVIDENCE_IMAGES, MAX_WAITING_SCREENSHOT_BYTES)
                .with_image_limit(MAX_ISSUE_EVIDENCE_IMAGE_BYTES),
        );
        let handled = !batch.sources.is_empty() || batch.notice.is_some();
        if handled {
            self.stage_issue_evidence_screenshots(batch, cx);
        }
        handled
            && !item
                .entries()
                .iter()
                .any(|entry| matches!(entry, ClipboardEntry::String(_)))
    }

    fn stage_issue_evidence_screenshots(&mut self, batch: IngestionBatch, cx: &mut Context<Self>) {
        let Some(scope) = self.issue_evidence_scope() else {
            return;
        };
        let Some(dialog) = &self.issue_evidence.writes.dialog else {
            return;
        };
        let Some(draft) = dialog.form.draft() else {
            return;
        };
        if matches!(dialog.phase, Submission::Saving | Submission::Unavailable) || draft.preparing {
            return;
        }
        let budget = self.evidence_screenshot_budget(&scope.issue, dialog.form.entry(), draft);
        let writes = &mut self.issue_evidence.writes;
        let next_id = writes.uploads.next_id;
        writes.uploads.next_id += budget.remaining_images as u64;
        let Some((origin, draft)) = self.issue_evidence_draft_mut() else {
            return;
        };
        draft.preparing = true;
        draft.refusal = None;
        cx.spawn(async move |this, cx| {
            let (images, refusal) = cx
                .background_spawn(async move { prepare(batch, budget, next_id) })
                .await;
            _ = this.update(cx, |this, cx| {
                if this.issue_evidence_scope_matches(&scope)
                    && let Some((current, draft)) = this.issue_evidence_draft_mut()
                    && current == origin
                {
                    draft.preparing = false;
                    draft.refusal = refusal.map(str::to_owned);
                    draft.screenshots.extend(images);
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn evidence_screenshot_budget(
        &self,
        issue: &str,
        entry: Option<&str>,
        draft: &IssueEvidenceDraft,
    ) -> AttachmentBudget {
        let uploads = &self.issue_evidence.writes.uploads;
        let used_slots = entry
            .and_then(|id| self.issue_evidence_entry(id))
            .map_or(0, |row| {
                row.data.media.len() + uploads.count(issue, &row.data.id)
            });
        let used_bytes: usize = uploads
            .rows
            .iter()
            .map(|row| &row.screenshot)
            .chain(&draft.screenshots)
            .map(|screenshot| screenshot.file.bytes.len())
            .sum();
        AttachmentBudget::new(
            MAX_ISSUE_EVIDENCE_IMAGES.saturating_sub(used_slots + draft.screenshots.len()),
            MAX_WAITING_SCREENSHOT_BYTES.saturating_sub(used_bytes),
        )
    }

    pub(super) fn issue_evidence_draft_mut(
        &mut self,
    ) -> Option<(FocusHandle, &mut IssueEvidenceDraft)> {
        let dialog = self.issue_evidence.writes.dialog.as_mut()?;
        Some((dialog.focus.clone(), dialog.form.draft_mut()?))
    }
}

fn prepare(
    batch: IngestionBatch,
    mut budget: AttachmentBudget,
    first: u64,
) -> (Vec<IssueEvidenceScreenshot>, Option<&'static str>) {
    let capacity = budget.remaining_images;
    let mut refusal = if batch.sources.len() > capacity {
        Some(CAPACITY_REFUSAL)
    } else {
        batch.notice.map(|_| IMAGE_REFUSAL)
    };
    let mut images = Vec::new();
    for source in batch.sources.into_iter().take(capacity) {
        match prepare_one(source, first + images.len() as u64) {
            Some(image) if budget.accepts(image.file.bytes.len()) => {
                budget.consume(image.file.bytes.len());
                images.push(image);
            }
            Some(_) => {
                refusal.get_or_insert(BYTE_BUDGET_REFUSAL);
            }
            None => {
                refusal.get_or_insert(IMAGE_REFUSAL);
            }
        }
    }
    (images, refusal)
}

fn prepare_one(source: AttachmentSource, id: u64) -> Option<IssueEvidenceScreenshot> {
    let (declaration, bytes) = ingest(source).ok()?;
    (declaration.is_image() && bytes.len() <= MAX_ISSUE_EVIDENCE_IMAGE_BYTES).then_some(
        IssueEvidenceScreenshot {
            id,
            file: Arc::new(PreparedScreenshot { declaration, bytes }),
        },
    )
}
