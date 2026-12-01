//! Keep the timeline preview anchored while its linked issues load.
use gpui_kit::App;
use subspace_api_client::Error;
use subspace_framework::dashboard::animated_collapsible::Disclosure;

use super::{IssuePreview, Pages};

pub(crate) struct HoverPreview {
    pub(crate) milestone: String,
    pub(crate) disclosure: Disclosure,
}

impl Pages {
    /// Updates the hover target and reports whether its issues need a read.
    pub(super) fn hover(&mut self, id: &str, hovered: bool, cx: &App) -> bool {
        if hovered {
            let preview = self.preview.get_or_insert_with(|| HoverPreview {
                milestone: id.to_owned(),
                disclosure: Disclosure::default(),
            });
            if preview.milestone != id || !preview.disclosure.is_open() {
                preview.milestone = id.to_owned();
                preview.disclosure.set_open(true, cx);
            }
            return !self.preview_issues.contains_key(id)
                && !self.issues.get(id).is_some_and(Result::is_ok);
        }
        if let Some(preview) = &mut self.preview
            && preview.milestone == id
            && preview.disclosure.is_open()
        {
            preview.disclosure.set_open(false, cx);
        }
        false
    }

    pub(crate) fn apply_issue_preview(
        &mut self,
        id: String,
        result: Result<IssuePreview, Error>,
        cx: &App,
    ) {
        if let Some(preview) = &mut self.preview
            && preview.milestone == id
            && preview.disclosure.is_open()
        {
            // Keep the sampled height while the new rows are measured.
            preview.disclosure.set_open(true, cx);
        }
        self.preview_issues.insert(id, result);
    }
}
