use gpui_kit::{App, Context, Window};
use subspace_api_client::{Backend, backend, projects::PlanningProject};

use super::{Form, Page, approvals::Approvals};

impl Form {
    pub(crate) fn for_settings<T: 'static>(
        project: &PlanningProject,
        version: u32,
        window: &mut Window,
        cx: &mut Context<T>,
    ) -> Self {
        match backend() {
            Backend::Nett => Self::nett_approval_settings(project, version, window, cx),
            _ => Self::new(project, version, window, cx),
        }
    }

    fn nett_approval_settings<T: 'static>(
        project: &PlanningProject,
        version: u32,
        window: &mut Window,
        cx: &mut Context<T>,
    ) -> Self {
        let form = Self::new(project, version, window, cx);
        let approvals = Approvals::load(project, window, cx);
        cx.observe(&approvals, |_, _, cx| cx.notify()).detach();
        Self {
            approvals: Some(approvals),
            approval_only: true,
            page: Page::Approvals,
            ..form
        }
    }
    pub(crate) fn version(&self, cx: &App) -> u32 {
        self.workflow
            .as_ref()
            .map_or(self.version, |workflow| workflow.read(cx).version())
    }

    pub(crate) fn accept_checkout_version(&mut self, previous: u32, version: u32, cx: &mut App) {
        if self.version(cx) == previous {
            self.version = version;
            if let Some(workflow) = &self.workflow {
                workflow.update(cx, |workflow, cx| {
                    workflow.accept_checkout_version(version, cx)
                });
            }
        }
    }
}
