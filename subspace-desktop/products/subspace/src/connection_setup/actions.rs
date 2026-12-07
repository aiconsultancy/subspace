use std::path::{Path, PathBuf};
use std::process::Command;

use gpui_kit::{AppContext as _, Context, PathPromptOptions};

use super::{InviteRequirement, PairingTransport, Setup, Work};

impl Setup {
    pub(super) fn choose_route(&mut self, index: usize, cx: &mut Context<Self>) {
        let route = match index {
            0 => PairingTransport::Embedded,
            1 => PairingTransport::System,
            _ => return,
        };
        if self.work != Work::Idle || self.transport == route {
            return;
        }
        self.transport = route;
        self.notice = None;
        self.check_address(cx);
    }

    pub(super) fn check_address(&mut self, cx: &mut Context<Self>) {
        self.address_revision = self.address_revision.wrapping_add(1);
        self.requirement = InviteRequirement::Checking;
        cx.notify();
        if self.transport != PairingTransport::System {
            return;
        }
        let revision = self.address_revision;
        let recovery = self.recovery.clone();
        let address = self.address(cx);
        cx.spawn(async move |view, cx| {
            let result = cx
                .background_spawn(async move { recovery.requires_sign_in_invite(&address) })
                .await;
            _ = view.update(cx, |view, cx| {
                if revision != view.address_revision {
                    return;
                }
                view.requirement = match result {
                    Ok(true) => InviteRequirement::Required,
                    Ok(false) => InviteRequirement::AlreadyPaired,
                    Err(message) => InviteRequirement::Invalid(message),
                };
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn choose_file(&mut self, cx: &mut Context<Self>) {
        if self.work != Work::Idle {
            return;
        }
        let prompt = match self.transport {
            PairingTransport::Embedded => "Choose device invite",
            PairingTransport::System => "Choose sign-in invite",
        };
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some(prompt.into()),
        });
        self.work = Work::Choosing;
        cx.notify();
        cx.spawn(async move |view, cx| {
            let result = picker.await;
            _ = view.update(cx, |view, cx| {
                view.work = Work::Idle;
                match result {
                    Ok(Ok(Some(paths))) => view.select_paths(&paths, cx),
                    Ok(Ok(None)) => {}
                    Ok(Err(_)) | Err(_) => {
                        view.notice = Some("Could not open the file picker.".into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn select_paths(&mut self, paths: &[PathBuf], cx: &mut Context<Self>) {
        if self.work != Work::Idle {
            return;
        }
        let [path] = paths else {
            self.notice = Some("Choose one invite file.".into());
            cx.notify();
            return;
        };
        self.notice = None;
        match self.transport {
            PairingTransport::Embedded => self.read_device_invite(path, cx),
            PairingTransport::System => {
                if let InviteRequirement::Required = self.requirement {
                    self.sign_in_invite = Some(path.clone());
                }
                cx.notify();
            }
        }
    }

    fn read_device_invite(&mut self, path: &Path, cx: &mut Context<Self>) {
        self.work = Work::Choosing;
        self.device_invite = None;
        cx.notify();
        let path = path.to_owned();
        let recovery = self.recovery.clone();
        cx.spawn(async move |view, cx| {
            let name = file_name(&path);
            let result = cx
                .background_spawn(async move { recovery.read_device_invite(&path) })
                .await;
            _ = view.update(cx, |view, cx| {
                view.work = Work::Idle;
                match result {
                    Ok(invite) => view.device_invite = Some((name.into(), invite)),
                    Err(error) => view.notice = Some(error),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn save(&mut self, cx: &mut Context<Self>) {
        let Some(choice) = self.choice(cx) else {
            return;
        };
        let recovery = self.recovery.clone();
        let confirmed = self.confirm_replacement;
        let resume = self.resume;
        self.work = Work::Saving;
        self.notice = None;
        cx.notify();
        cx.spawn(async move |view, cx| {
            let result = cx
                .background_spawn(async move {
                    recovery.save(choice, confirmed)?;
                    resume()
                })
                .await;
            _ = view.update(cx, |view, cx| {
                match result {
                    Ok(()) => cx.quit(),
                    Err(error) => {
                        view.work = Work::Idle;
                        view.notice = Some(error);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }
}

pub(super) fn file_name(path: &Path) -> String {
    path.file_name().map_or_else(
        || "Selected invite".into(),
        |name| name.to_string_lossy().into_owned(),
    )
}

pub(super) fn continue_startup() -> Result<(), String> {
    let unavailable = || "Settings saved. Could not reopen Subspace. Open it again to continue.";
    let application = std::env::current_exe().map_err(|_| unavailable())?;
    // A new process inherits the profile and any launch overrides. On
    // macOS the platform's normal restart uses `open`, which can lose them.
    Command::new(application)
        .spawn()
        .map(drop)
        .map_err(|_| unavailable().into())
}
