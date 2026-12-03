//! Offline seed for the real retained updater. Never starts an update request.

#[cfg(any(test, feature = "test-support"))]
pub(in crate::app) fn seed_failure(cx: &mut gpui_kit::App) {
    if let Some(panel) = super::panel(cx) {
        panel.update(cx, |panel, cx| {
            panel.apply(super::updates::UpdateEvent::CheckRequested, cx);
            panel.apply_check(
                Err("Could not check for updates. Fixture service unavailable.".into()),
                cx,
            );
        });
    }
}

/// The state after an update to `version` installed, for capture evidence of
/// Quit and restart. Installs nothing.
#[cfg(any(test, feature = "capture"))]
pub(in crate::app) fn seed_installed(version: &str, cx: &mut gpui_kit::App) {
    if let Some(panel) = super::panel(cx) {
        panel.update(cx, |panel, cx| {
            let installed = subspace_update::Installed {
                previous_version: panel.current_version().to_owned(),
                version: version.to_owned(),
                path: std::path::PathBuf::new(),
            };
            panel.state = super::updates::UpdateState::Installed(installed);
            panel.error_details = None;
            cx.notify();
        });
    }
}

/// Update states for captures using fixture data, without fetching or replacing an app.
#[cfg(feature = "capture")]
pub(in crate::app) fn seed_update(stage: &str, cx: &mut gpui_kit::App) -> Result<(), String> {
    use super::updates::{Found, ReleaseInfo, UpdateEvent, UpdateState};
    use subspace_update::{Installed, UpdateProgress};

    const KIB: u64 = 1024;
    const MIB: u64 = KIB * KIB;
    const TENTHS_PER_MIB: u64 = 10;
    const RECEIVED_MIB_TENTHS: u64 = 677;
    const TOTAL_MIB_TENTHS: u64 = 1024;

    let panel = super::panel(cx).ok_or("This build has no updater")?;
    let release = ReleaseInfo {
        version: "1.2.0".into(),
        html_url: "https://example.test/releases/1.2.0".into(),
    };
    panel.update(cx, |panel, cx| {
        match stage {
            "available" => {
                panel.state = UpdateState::Checking;
                panel.apply(UpdateEvent::CheckResult(Ok(Found::Newer(release))), cx);
            }
            "download" => {
                panel.state = UpdateState::Installing(release);
                panel.apply_progress(
                    UpdateProgress::Downloading {
                        received: RECEIVED_MIB_TENTHS * MIB / TENTHS_PER_MIB,
                        total: Some(TOTAL_MIB_TENTHS * MIB / TENTHS_PER_MIB),
                    },
                    cx,
                );
            }
            "finished" => {
                let installed = Installed {
                    previous_version: panel.current_version().to_owned(),
                    version: release.version.clone(),
                    path: std::path::PathBuf::new(),
                };
                panel.state = UpdateState::Installing(release);
                panel.apply(UpdateEvent::InstallResult(Ok(installed)), cx);
            }
            _ => return Err(format!("Unknown update fixture: {stage}")),
        }
        Ok(())
    })
}
