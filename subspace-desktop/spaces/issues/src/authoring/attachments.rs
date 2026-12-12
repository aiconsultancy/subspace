pub(super) mod rows;
#[cfg(test)]
mod tests;
use crate::Issues;
use crate::media::intake::ingest;
use gpui_kit::{AppContext as _, Context, IntoElement as _, PathPromptOptions};
use subspace_api_client::uploads::UploadError;
use subspace_framework::dashboard::chat_input::attachments::{IngestionBatch, path_batch};
// qual:allow(coupling, oi) reason: "Native picker, clipboard leases and background preflight are coordinated at this UI lifecycle boundary."
impl Issues {
    pub(super) fn install_comment_attachments(
        &self,
        entity: &gpui_kit::Entity<subspace_framework::dashboard::composer::Composer>,
        parent: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let owner = self.weak.clone();
        let origin = (self.authoring.scope, self.authoring.issue.clone());
        entity.update(cx, |composer, cx| {
            composer.set_accessory(
                move |_, cx| {
                    owner
                        .update(cx, |this, cx| {
                            if origin != (this.authoring.scope, this.authoring.issue.clone()) {
                                return gpui_kit::div().into_any_element();
                            }
                            let draft = this
                                .hub
                                .as_ref()
                                .zip(this.authoring.issue.as_ref())
                                .and_then(|(hub, issue)| {
                                    hub.comment_draft(issue, parent.as_deref())
                                });
                            rows::rows(
                                this,
                                parent.as_deref(),
                                draft.as_ref(),
                                &subspace_framework::dashboard::Tokens::current(cx),
                                cx,
                            )
                        })
                        .unwrap_or_else(|_| gpui_kit::div().into_any_element())
                },
                cx,
            )
        });
    }
    fn image_target(
        &self,
        parent: Option<&str>,
    ) -> Option<(
        subspace_api_client::hub::Hub,
        String,
        subspace_api_client::hub::ScopeGeneration,
    )> {
        let (hub, issue) = self.hub.clone().zip(self.authoring.issue.clone())?;
        if hub.comment_reason(&issue, parent).is_some()
            || hub
                .comment_draft(&issue, parent)
                .is_some_and(|d| d.is_frozen())
        {
            return None;
        }
        Some((hub, issue, self.authoring.scope?))
    }
    pub(super) fn subscribe_comment_images(
        &self,
        entity: &gpui_kit::Entity<subspace_framework::dashboard::composer::Composer>,
        parent: Option<String>,
        cx: &mut Context<Self>,
    ) -> gpui_kit::Subscription {
        let origin = (self.authoring.scope, self.authoring.issue.clone());
        cx.subscribe(
            entity,
            move |this,
                  _,
                  event: &subspace_framework::dashboard::composer::ComposerImagePaste,
                  cx| {
                if origin == (this.authoring.scope, this.authoring.issue.clone())
                    && !this.issue_evidence_dialog_open()
                {
                    this.ingest_comment_images(parent.clone(), event.0.clone(), cx);
                }
            },
        )
    }
    pub(super) fn attach_comment_images(&mut self, parent: Option<String>, cx: &mut Context<Self>) {
        let origin = (self.authoring.scope, self.authoring.issue.clone());
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Attach files".into()),
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = paths.await {
                _ = this.update(cx, |this, cx| {
                    if origin == (this.authoring.scope, this.authoring.issue.clone()) {
                        this.ingest_comment_images(parent, path_batch(paths), cx);
                    }
                });
            }
        })
        .detach();
    }

    pub(super) fn ingest_comment_images(
        &mut self,
        parent: Option<String>,
        batch: IngestionBatch,
        cx: &mut Context<Self>,
    ) {
        if self.authoring.intake_busy {
            self.authoring.intake_error = Some("Wait for these images to finish preparing.".into());
            cx.notify();
            return;
        }
        let Some((hub, issue, generation)) = self.image_target(parent.as_deref()) else {
            return;
        };
        let Ok(intake) = hub.begin_comment_image_intake(generation, &issue, parent.as_deref())
        else {
            return;
        };
        let origin = (generation, issue.clone());
        self.authoring.intake_busy = true;
        cx.spawn(async move |this, cx| {
            let error = cx
                .background_spawn(async move {
                    let mut error = batch.notice.map(|_| "Some attachments were omitted because they exceed the image or draft limits.".to_string());
                    if batch.sources.len() > subspace_api_client::uploads::MAX_DRAFT_IMAGES {
                        error = Some(UploadError::Budget.to_string());
                    }
                    for source in batch
                        .sources
                        .into_iter()
                        .take(subspace_api_client::uploads::MAX_DRAFT_IMAGES)
                    {
                        if !intake.current() {
                            break;
                        }
                        if let Err(failure) = ingest(source)
                            .and_then(|(declaration, bytes)| intake.attach(declaration, bytes))
                        {
                            error = Some(failure.to_string());
                        }
                    }
                    error
                })
                .await;
            _ = this.update(cx, |this, cx| {
                if this.authoring.scope == Some(origin.0)
                    && this.authoring.issue.as_ref() == Some(&origin.1)
                {
                    this.authoring.intake_error = error;
                    this.authoring.intake_busy = false;
                    cx.notify();
                }
            });
        })
        .detach();
    }
}
