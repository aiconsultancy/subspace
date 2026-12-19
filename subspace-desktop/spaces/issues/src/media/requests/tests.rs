use gpui_kit::Context;
use subspace_api_client::model::IssueMedia;

use super::{Issues, MediaView, Preview, Request, key};

impl MediaView {
    pub(crate) fn preview_state_for_test(&self, media: &IssueMedia) -> (bool, bool) {
        let id = key(media);
        (self.tasks.contains_key(&id), self.cache.get(&id).is_some())
    }
}

impl Issues {
    pub(crate) fn start_preview_for_test(&mut self, media: IssueMedia, cx: &mut Context<Self>) {
        self.ensure_image(media, cx);
    }

    pub(crate) fn finish_preview_for_test(&mut self, media: &IssueMedia, cx: &mut Context<Self>) {
        let request = Request {
            id: key(media),
            issue: self.media.issue.clone(),
            scope: self.media.scope.unwrap(),
            revision: self.media.revision.unwrap(),
        };
        self.finish_image(&request, media, Preview::Failed, false, cx);
    }
}
