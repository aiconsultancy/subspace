use gpui_kit::component::WindowExt as _;
use gpui_kit::{App, Context, PromptLevel, SharedString, Window};
use subspace_dashboard::Toast;

use super::updates::{Found, UpdateEvent, UpdateState};
use super::{SubspaceApp, panel};

#[derive(Clone, Debug)]
pub(in crate::app) enum UpdateNotice {
    Available(SharedString),
    Installed(SharedString),
    InstallFailed,
}

impl UpdateNotice {
    pub(super) fn from_transition(state: &UpdateState, event: &UpdateEvent) -> Option<Self> {
        match (state, event) {
            (UpdateState::Checking, UpdateEvent::CheckResult(Ok(Found::Newer(release)))) => {
                Some(Self::Available(release.version.clone().into()))
            }
            (UpdateState::Installing(_), UpdateEvent::InstallResult(Ok(installed))) => {
                Some(Self::Installed(installed.version.clone().into()))
            }
            (UpdateState::Installing(_), UpdateEvent::InstallResult(Err(_))) => {
                Some(Self::InstallFailed)
            }
            _ => None,
        }
    }

    pub(in crate::app) fn toast(&self) -> Toast {
        match self {
            Self::Available(version) => Toast::info(format!("Version {version} is available")),
            Self::Installed(version) => Toast::info(format!(
                "Version {version} installed. Restart to finish updating."
            )),
            Self::InstallFailed => {
                Toast::error("Update installation failed. See About for details.")
            }
        }
    }

    pub(in crate::app) fn label(&self) -> &'static str {
        match self {
            Self::Available(_) => "Install update",
            Self::Installed(_) => "Restart",
            Self::InstallFailed => "View details",
        }
    }

    pub(in crate::app) fn is_current(&self, cx: &App) -> bool {
        panel(cx).is_some_and(|entity| self.matches(&entity.read(cx).state))
    }

    fn matches(&self, state: &UpdateState) -> bool {
        match (self, state) {
            (Self::Available(version), UpdateState::Available(release)) => {
                version.as_ref() == release.version.as_str()
            }
            (Self::Installed(version), UpdateState::Installed(installed)) => {
                version.as_ref() == installed.version.as_str()
            }
            (Self::InstallFailed, UpdateState::Failed(_)) => true,
            _ => false,
        }
    }

    pub(super) fn prompt_if_installed(
        &self,
        app: &SubspaceApp,
        window: &mut Window,
        cx: &mut Context<SubspaceApp>,
    ) {
        let Self::Installed(version) = self else {
            return;
        };
        if !window.is_window_active() || window.has_active_dialog(cx) || !app.ready_for_about(cx) {
            return;
        }

        let notice = self.clone();
        let body = format!("Version {version} is installed. Restart to finish updating.");
        let answer = window.prompt(
            PromptLevel::Info,
            "Update installed",
            Some(&body),
            &["Later", "Restart now"],
            cx,
        );
        cx.spawn_in(window, async move |app, cx| {
            if answer.await == Ok(1) {
                let _ = app.update_in(cx, |app, window, cx| notice.activate(app, window, cx));
            }
        })
        .detach();
    }

    pub(in crate::app) fn activate(
        &self,
        app: &mut SubspaceApp,
        window: &mut Window,
        cx: &mut Context<SubspaceApp>,
    ) {
        let Some(entity) = panel(cx).filter(|panel| self.matches(&panel.read(cx).state)) else {
            return;
        };
        match self {
            Self::Available(_) => {
                let started = entity.update(cx, |panel, cx| {
                    panel.install(cx);
                    matches!(panel.state, UpdateState::Installing(_))
                });
                if started {
                    app.push_toast(Toast::info("Installing update…"), cx);
                }
            }
            Self::Installed(_) => app.request_restart(cx),
            Self::InstallFailed => app.open_about(&crate::app::OpenAbout, window, cx),
        }
    }
}
