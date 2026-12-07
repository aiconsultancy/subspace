//! The product's pairing form, shown before the workspace starts.
mod actions;
#[cfg(test)]
mod tests;
mod view;

use std::path::PathBuf;
use std::process::ExitCode;

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::{AppContext as _, Context, Entity, SharedString, Subscription, Window, px, size};
use subspace_framework::product::ProductDescriptor;

use crate::connection::{self, PairingTransport};
use crate::connection_recovery::{Choice, DeviceInvite, Recovery};
use crate::launch::Failure;

const WIDTH: f32 = 620.;
const HEIGHT: f32 = 490.;

pub(crate) fn report(descriptor: &ProductDescriptor, failure: &Failure, desktop: bool) -> ExitCode {
    let paired_build = crate::identity::backend() == crate::settings::ApiBackend::Subspace;
    let Some(recovery) = (desktop && paired_build)
        .then(|| Recovery::for_failure(descriptor, env!("CARGO_PKG_VERSION"), failure))
        .flatten()
    else {
        return connection::report(&descriptor.display_name, failure, desktop);
    };
    eprintln!(
        "Subspace cannot start: {}",
        recovery.diagnostic.as_deref().unwrap_or(recovery.message)
    );
    subspace_framework::shell::open_startup_window(
        &descriptor.display_name,
        size(px(WIDTH), px(HEIGHT)),
        move |window, cx| cx.new(|cx| Setup::new(recovery, actions::continue_startup, window, cx)),
    )
}

struct Setup {
    recovery: Recovery,
    resume: fn() -> Result<(), String>,
    transport: PairingTransport,
    address: Entity<InputState>,
    device_invite: Option<(SharedString, DeviceInvite)>,
    sign_in_invite: Option<PathBuf>,
    requirement: InviteRequirement,
    address_revision: u64,
    confirm_replacement: bool,
    work: Work,
    notice: Option<String>,
    _address_changes: Subscription,
}

enum InviteRequirement {
    Checking,
    Required,
    AlreadyPaired,
    Invalid(String),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Work {
    Idle,
    Choosing,
    Saving,
}

impl Setup {
    fn new(
        recovery: Recovery,
        resume: fn() -> Result<(), String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let address = cx.new(|cx| {
            let mut field = InputState::new(window, cx);
            field.set_value(recovery.address.clone(), window, cx);
            field
        });
        let address_changes = cx.subscribe(&address, |this, _, event: &InputEvent, cx| {
            if let InputEvent::Change = event {
                this.notice = None;
                this.sign_in_invite = None;
                this.check_address(cx);
            }
        });
        let mut setup = Self {
            transport: recovery.transport,
            recovery,
            resume,
            address,
            device_invite: None,
            sign_in_invite: None,
            requirement: InviteRequirement::Checking,
            address_revision: 0,
            confirm_replacement: false,
            work: Work::Idle,
            notice: None,
            _address_changes: address_changes,
        };
        setup.check_address(cx);
        setup
    }

    fn address(&self, cx: &Context<Self>) -> String {
        self.address.read(cx).value().trim().to_owned()
    }

    fn can_save(&self, cx: &Context<Self>) -> bool {
        if self.work != Work::Idle || (self.recovery.malformed && !self.confirm_replacement) {
            return false;
        }
        match self.transport {
            PairingTransport::Embedded => self.device_invite.is_some(),
            PairingTransport::System => match self.requirement {
                InviteRequirement::Checking | InviteRequirement::Invalid(_) => false,
                InviteRequirement::Required => self.sign_in_invite.is_some(),
                InviteRequirement::AlreadyPaired => {
                    self.transport != self.recovery.transport
                        || self.address(cx) != self.recovery.address
                        || self.confirm_replacement
                        || self.recovery.needs_repair
                }
            },
        }
    }

    fn choice(&self, cx: &Context<Self>) -> Option<Choice> {
        if !self.can_save(cx) {
            return None;
        }
        match self.transport {
            PairingTransport::Embedded => self
                .device_invite
                .as_ref()
                .map(|(_, invite)| Choice::Embedded(invite.clone())),
            PairingTransport::System => Some(Choice::System {
                address: self.address(cx),
                invite: self.sign_in_invite.clone(),
            }),
        }
    }
}
