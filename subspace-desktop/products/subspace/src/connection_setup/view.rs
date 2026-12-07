use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::radio::{Radio, RadioGroup};
use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{
    Context, Div, ExternalPaths, InteractiveElement as _, IntoElement, ParentElement as _, Render,
    StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, Window, div,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button, dialog_button},
    dialog,
    fields::{self, InputRole},
    links,
    rich::plain_text,
};
use subspace_framework::lucide::IconName;

use super::{InviteRequirement, PairingTransport, Setup, Work, actions::file_name};

impl Render for Setup {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        v_flex()
            .id("connection-setup")
            .test_support()
            .size_full()
            .p_6()
            .gap_4()
            .bg(tokens.bg)
            .text_color(tokens.fg)
            .child(fields::heading("Set up this device", cx))
            .child(
                div()
                    .id("connection-setup-scroll")
                    .min_h_0()
                    .flex_1()
                    .overflow_y_scroll()
                    .child(self.form(&tokens, cx)),
            )
            .child(self.footer(cx))
    }
}

impl Setup {
    fn form(&self, tokens: &Tokens, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_4()
            .child(plain_text("setup-reason", self.recovery.message))
            .children(
                self.recovery
                    .diagnostic
                    .as_deref()
                    .map(|detail| plain_text("setup-diagnostic", detail)),
            )
            .child(self.route_picker(cx))
            .child(match self.transport {
                PairingTransport::Embedded => self.device_form(tokens, cx),
                PairingTransport::System => self.system_form(tokens, cx),
            })
            .children(self.recovery.malformed.then(|| {
                Checkbox::new("confirm-connection-replacement")
                    .label("Back up and replace the unreadable connection settings")
                    .checked(self.confirm_replacement)
                    .disabled(self.work != Work::Idle)
                    .on_click(cx.listener(|view, checked: &bool, _, cx| {
                        view.confirm_replacement = *checked;
                        cx.notify();
                    }))
            }))
    }

    fn route_picker(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let selected = match self.transport {
            PairingTransport::Embedded => 0,
            PairingTransport::System => 1,
        };
        fields::form_field(
            "How will this device connect?",
            RadioGroup::vertical("setup-route")
                .selected_index(Some(selected))
                .disabled(self.work != Work::Idle)
                .child(Radio::new("setup-embedded").label("Import a device invite"))
                .child(Radio::new("setup-system").label("Use an existing private network"))
                .on_change(cx.listener(|view, index: &usize, _, cx| {
                    view.choose_route(*index, cx);
                })),
        )
    }

    fn device_form(&self, tokens: &Tokens, cx: &mut Context<Self>) -> Div {
        let label = match &self.device_invite {
            Some((name, invite)) => format!("{name} · Server: {}", invite.address()),
            None => {
                "On a paired computer, choose Settings → Headscale → Create device invite.".into()
            }
        };
        v_flex()
            .gap_2()
            .child(self.invite_picker("Choose device invite…", cx))
            .child(plain_text("device-invite-summary", &label))
            .children(self.recovery.address_source().map(|source| {
                plain_text(
                    "device-invite-address-source",
                    &format!("API address: {}. Set by {source}.", self.recovery.address),
                )
            }))
            .children(
                self.notice
                    .as_ref()
                    .map(|message| fields::field_error(tokens, "device-invite-error", message)),
            )
    }

    fn system_form(&self, tokens: &Tokens, cx: &mut Context<Self>) -> Div {
        let source = self.recovery.address_source();
        let detail = match &self.requirement {
            InviteRequirement::Checking => "Checking this device’s pairing…".into(),
            InviteRequirement::AlreadyPaired => {
                "Already paired with this server. No invite needed.".into()
            }
            InviteRequirement::Required => self.sign_in_invite.as_ref().map_or_else(
                || {
                    "On a paired computer, choose Settings → Headscale → Create sign-in invite…"
                        .into()
                },
                |path| file_name(path),
            ),
            InviteRequirement::Invalid(_) => String::new(),
        };
        v_flex()
            .gap_2()
            .child(plain_text(
                "setup-network-help",
                "Connect Tailscale, Cloudflare WARP or another private network that reaches this server.",
            ))
            .child(fields::form_field(
                "Subspace API address",
                fields::input(&self.address, InputRole::Configuration, "Subspace API address")
                    .disabled(source.is_some() || self.work != Work::Idle),
            ))
            .children(source.map(|source| {
                plain_text("setup-address-source", &format!("Set by {source}."))
            }))
            .children(match &self.requirement {
                InviteRequirement::Invalid(error) => {
                    Some(fields::field_error(tokens, "setup-address-error", error))
                }
                InviteRequirement::Checking
                | InviteRequirement::AlreadyPaired
                | InviteRequirement::Required => None,
            })
            .children(if let InviteRequirement::Required = self.requirement {
                Some(self.invite_picker("Choose sign-in invite…", cx))
            } else {
                None
            })
            .child(plain_text("sign-in-invite-summary", &detail))
            .children(self.notice.as_ref().map(|message| {
                fields::field_error(tokens, "sign-in-invite-error", message)
            }))
    }

    fn invite_picker(
        &self,
        label: &'static str,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        h_flex()
            .id("setup-invite-picker")
            .on_drop(cx.listener(|view, paths: &ExternalPaths, _, cx| {
                view.select_paths(paths.paths(), cx);
            }))
            .child(
                action_button(
                    "choose-setup-invite",
                    Intent::Neutral,
                    Some(IconName::FolderOpen),
                    label,
                )
                .disabled(self.work != Work::Idle)
                .on_click(cx.listener(|view, _, _, cx| view.choose_file(cx))),
            )
    }

    fn footer(&self, cx: &mut Context<Self>) -> Div {
        let mut detail = format!(
            "{}\n\nProfile: {}",
            self.recovery.message,
            self.recovery.profile.display()
        );
        if let Some(diagnostic) = &self.recovery.diagnostic {
            detail.push_str("\n\n");
            detail.push_str(diagnostic);
        }
        if let Some(notice) = &self.notice {
            detail.push_str("\n\n");
            detail.push_str(notice);
        }
        let label = if self.work == Work::Saving {
            "Saving…"
        } else {
            "Save and continue"
        };
        dialog::footer()
            .child(
                dialog_button(
                    "copy-setup-details",
                    Intent::Neutral,
                    Some(IconName::Copy),
                    "Copy details",
                )
                .on_click(move |_, _, cx| links::copy(detail.as_str(), cx)),
            )
            .child(
                dialog_button("quit-setup", Intent::Quiet, Some(IconName::LogOut), "Quit")
                    .disabled(self.work == Work::Saving)
                    .on_click(|_, _, cx| cx.quit()),
            )
            .child(
                dialog_button(
                    "save-setup",
                    Intent::Primary,
                    Some(IconName::ArrowRight),
                    label,
                )
                .disabled(!self.can_save(cx))
                .on_click(cx.listener(|view, _, _, cx| view.save(cx))),
            )
    }
}
