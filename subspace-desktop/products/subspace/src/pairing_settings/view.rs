use super::{InviteNetwork, Page, browser::BrowserAction};
use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _, Render,
    Styled as _, Window, div,
};
use subspace_api_client::pairing::{Device, HeadscaleState};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    anchored, fields,
};
use subspace_framework::lucide::IconName;

const SELF_INVITES_WAIT: &str =
    "Waiting for your last invite request to finish before you create another invite.";

impl Render for Page {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        self.phone_page(&tokens, cx)
            .unwrap_or_else(|| self.devices_page(&tokens, cx))
    }
}

impl Page {
    /// Pair a phone or tablet, in place of the device list while it is open.
    fn phone_page(&self, tokens: &Tokens, cx: &mut Context<Self>) -> Option<AnyElement> {
        self.phone_screen(cx).map(|screen| {
            v_flex()
                .id("headscale-settings")
                .min_w_0()
                .gap_4()
                .child(Self::phone_section(screen, tokens, cx))
                .into_any_element()
        })
    }

    fn devices_page(&self, tokens: &Tokens, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.working || self.loading;
        v_flex()
            .id("headscale-settings")
            .min_w_0()
            .gap_4()
            .child(fields::heading("Paired devices", cx))
            .child(fields::note(
                tokens,
                "Device changes take effect immediately.",
            ))
            .children(
                self.self_invites_wait(cx)
                    .then(|| fields::note(tokens, SELF_INVITES_WAIT)),
            )
            .children(
                self.browser_url
                    .as_ref()
                    .map(|_| self.browser_section(tokens, cx)),
            )
            .children(self.member_invites.then(|| self.new_member_section(cx)))
            .children(
                self.message
                    .as_ref()
                    .map(|message| fields::note(tokens, self.message_text(message))),
            )
            .children(
                self.admin
                    .then(|| anchored::select(&self.people).disabled(busy)),
            )
            .children((!self.unavailable && !self.loading).then(|| self.invite_section(tokens, cx)))
            .children(
                self.loading
                    .then(|| fields::note(tokens, "Loading devices…")),
            )
            .children(
                (!self.loading
                    && !self.unavailable
                    && self.devices.is_empty()
                    && self.message.is_none())
                .then(|| fields::note(tokens, "No devices have been paired.")),
            )
            .children(
                self.devices
                    .iter()
                    .map(|device| device_row(device, tokens, busy, cx)),
            )
            .into_any_element()
    }
}

impl Page {
    fn message_text(&self, message: &super::Message) -> String {
        let text = message.text();
        if self.admin
            && !self.loading
            && message
                .recovery_member()
                .is_some_and(|id| self.selected == Some(id))
        {
            format!("{text} Create a recovery invite for the selected member.")
        } else {
            text.to_owned()
        }
    }

    fn browser_section(&self, tokens: &Tokens, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let busy = self.loading || self.working || self.self_invites_wait(cx);
        let open = action_button(
            "pair-default-browser",
            Intent::Primary,
            Some(IconName::ExternalLink),
            "Pair default browser",
        )
        .disabled(busy)
        .on_click(cx.listener(|page, _, _, cx| page.pair_browser(BrowserAction::Open, cx)));
        let copy = action_button(
            "copy-browser-invite",
            Intent::Neutral,
            Some(IconName::Copy),
            "Copy browser invite",
        )
        .disabled(busy)
        .on_click(cx.listener(|page, _, _, cx| page.pair_browser(BrowserAction::Copy, cx)));

        v_flex()
            .gap_2()
            .child(fields::heading("Browser sign-in", cx))
            .child(h_flex().flex_wrap().gap_2().child(open).child(copy))
            .child(fields::note(
                tokens,
                "A new invite replaces any pending invite for your account.",
            ))
            .children(
                self.browser_invite
                    .note()
                    .map(|note| fields::note(tokens, note)),
            )
    }

    fn invite_section(&self, tokens: &Tokens, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let available = !self.working && !self.loading;
        let can_invite = available && !self.device_invites_wait(cx);
        let managed = matches!(self.invite_network, InviteNetwork::Managed(_));
        let unavailable = matches!(self.invite_network, InviteNetwork::Unavailable);
        let create = action_button(
            "create-device-invite",
            if self.browser_url.is_some() {
                Intent::Neutral
            } else {
                Intent::Primary
            },
            None,
            if managed {
                "Create device invite…"
            } else {
                "Create sign-in invite…"
            },
        )
        .disabled(!can_invite || unavailable)
        .on_click(cx.listener(|this, _, _, cx| this.create_invite(cx)));
        let sign_in = managed.then(|| {
            action_button(
                "create-sign-in-invite",
                Intent::Neutral,
                Some(IconName::KeyRound),
                "Create sign-in invite…",
            )
            .disabled(!can_invite)
            .on_click(cx.listener(|this, _, _, cx| this.create_sign_in_invite(cx)))
        });
        let refresh = action_button("refresh-devices", Intent::Quiet, None, "Refresh devices")
            .disabled(!available)
            .on_click(cx.listener(|this, _, _, cx| {
                this.message = None;
                this.load_members(cx);
            }));
        let phone = action_button(
            "pair-phone-or-tablet",
            Intent::Neutral,
            Some(IconName::Smartphone),
            "Pair a phone or tablet",
        )
        .disabled(!self.can_pair_phone(cx))
        .on_click(cx.listener(|page, _, _, cx| page.start_phone_pairing(cx)));
        v_flex().gap_2()
            .child(h_flex().flex_wrap().gap_2().child(create).children(sign_in).child(phone).child(refresh))
            .child(fields::note(tokens, if unavailable {
                "Could not verify the Headscale coordinator. Refresh before creating an invite."
            } else if managed {
                "A device invite joins Headscale and pairs Subspace. Use a sign-in invite for a device already on a private network. A new invite replaces any pending invite for that person."
            } else {
                "A sign-in invite pairs Subspace on a device that already has private network access. A new invite replaces any pending invite for that person."
            }))
    }
}

fn device_row(
    device: &Device,
    tokens: &Tokens,
    busy: bool,
    cx: &mut Context<Page>,
) -> impl IntoElement + use<> {
    let revoked = device.revoked_at.is_some();
    let status = if matches!(device.headscale, Some(HeadscaleState::Removing)) {
        "Sign-in revoked · Headscale removal pending"
    } else if matches!(device.headscale, Some(HeadscaleState::Removed)) {
        "Sign-in revoked · Removed from Headscale"
    } else if revoked {
        "Sign-in revoked"
    } else if device.current {
        "This device"
    } else {
        "Paired"
    };
    let id = device.id;
    let label = device.label.as_deref().unwrap_or("Unnamed device");
    let added = device.created_at.format("%d %b %Y");
    let details = device.last_used_at.map_or_else(
        || format!("{status} · Added {added}"),
        |time| {
            format!(
                "{status} · Added {added} · Last used {}",
                time.format("%d %b %Y, %H:%M UTC")
            )
        },
    );
    h_flex()
        .id(format!("paired-device-{id}"))
        .gap_2()
        .justify_between()
        .items_center()
        .child(
            v_flex()
                .min_w_0()
                .child(div().child(label.to_owned()))
                .child(fields::note(tokens, details)),
        )
        .children((!device.current && !revoked).then(|| {
            action_button(
                format!("revoke-device-{id}"),
                Intent::Quiet,
                None,
                "Revoke sign-in…",
            )
            .disabled(busy)
            .on_click(cx.listener(move |this, _, window, cx| this.confirm_removal(id, window, cx)))
        }))
}
