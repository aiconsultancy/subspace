use super::phone_flow::{PhonePairings, Screen, SelfInvite, Showing};
use super::{InviteNetwork, Page};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, Context, Entity, Image, ImageFormat, InteractiveElement as _, IntoElement,
    ParentElement as _, Styled as _, TestSupportExt as _, div, img,
};
use std::sync::Arc;
use subspace_framework::core::Secret;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    fields,
};
use subspace_framework::lucide::IconName;

const SCAN: &str =
    "Scan the code with the Subspace app on the phone or tablet, or copy the link to it.";
const SIGN_IN_ONLY: &str =
    "This is a sign-in invite. The phone or tablet must already reach the private network.";
const COPIED: &str =
    "Link copied. It pairs one device, so share it only with the phone or tablet you are pairing.";

impl Page {
    /// Whether this page may start pairing: only for the signed-in person's
    /// own devices, once the invite network is known, and not while an
    /// attempt, perhaps another account's, or another self-invite request
    /// is under way.
    pub(super) fn can_pair_phone(&self, cx: &App) -> bool {
        !self.working
            && !self.loading
            && self.selected.is_none()
            && !matches!(self.invite_network, InviteNetwork::Unavailable)
            && !self.phone.read(cx).is_under_way()
            && !self.self_invites_wait(cx)
    }

    /// Whether a new invite for the signed-in person must wait for one of
    /// that person's invite requests in flight, of any kind, which would
    /// revoke it when it commits. Browser invites are always the signed-in
    /// person's, whoever is selected.
    pub(super) fn self_invites_wait(&self, cx: &App) -> bool {
        self.phone.read(cx).self_invites_wait()
    }

    /// Whether the device and sign-in invite actions must wait: they invite
    /// the signed-in person only while no other member is selected.
    pub(super) fn device_invites_wait(&self, cx: &App) -> bool {
        self.selected.is_none() && self.self_invites_wait(cx)
    }

    /// Admits a self-invite request with the app's coordinator. Returns it
    /// with the coordinator, which must end it whatever happens to the page.
    pub(super) fn begin_self_invite(
        &self,
        cx: &mut Context<Self>,
    ) -> Option<(Entity<PhonePairings>, SelfInvite)> {
        let pairings = self.phone.clone();
        let request = pairings.update(cx, |pairings, cx| pairings.begin_self_invite(cx))?;
        Some((pairings, request))
    }

    /// Replaces an invite that could not be confirmed with a new one.
    pub(super) fn restart_phone_pairing(&mut self, cx: &mut Context<Self>) {
        self.phone.update(cx, |pairings, cx| pairings.close(cx));
        self.start_phone_pairing(cx);
    }

    pub(super) fn start_phone_pairing(&mut self, cx: &mut Context<Self>) {
        if !self.can_pair_phone(cx) {
            return;
        }
        let coordinator = match &self.invite_network {
            InviteNetwork::Managed(origin) => Some(origin.clone()),
            InviteNetwork::Separate | InviteNetwork::Unavailable => None,
        };
        self.phone
            .update(cx, |pairings, cx| pairings.open(coordinator, cx));
    }

    /// The screen, when the coordinator has one open for this account.
    pub(super) fn phone_screen(&self, cx: &App) -> Option<Screen> {
        self.phone.read(cx).screen(cx)
    }

    pub(super) fn phone_section(
        screen: Screen,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        v_flex()
            .id("phone-pairing")
            .test_support()
            .gap_2()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(fields::heading("Pair a phone or tablet", cx))
                    .child(close_button(cx)),
            )
            .child(phone_content(screen, tokens, cx))
    }
}

fn close_button(cx: &mut Context<Page>) -> impl IntoElement + use<> {
    action_button(
        "close-phone-pairing",
        Intent::Quiet,
        Some(IconName::X),
        "Close",
    )
    .on_click(cx.listener(|page, _, _, cx| {
        page.phone.update(cx, |pairings, cx| pairings.close(cx));
    }))
}

fn phone_content(screen: Screen, tokens: &Tokens, cx: &mut Context<Page>) -> AnyElement {
    match screen {
        Screen::Creating => fields::note(tokens, "Creating a pairing invite…").into_any_element(),
        Screen::Showing(shown) => showing(shown, tokens, cx),
        Screen::Confirming => {
            fields::note(tokens, "Checking whether the invite was used…").into_any_element()
        }
        Screen::Unconfirmed => unconfirmed(tokens, cx),
        Screen::Expired => retry(
            tokens,
            "This invite has expired.",
            IconName::Plus,
            "Create a new invite",
            cx,
        ),
        Screen::Paired(label) => fields::note(
            tokens,
            format!(
                "Paired with {}.",
                label.as_deref().unwrap_or("an unnamed device")
            ),
        )
        .into_any_element(),
        Screen::Failed(failure) => retry(
            tokens,
            failure.message(),
            IconName::RefreshCw,
            "Try again",
            cx,
        ),
    }
}

fn showing(shown: Showing, tokens: &Tokens, cx: &mut Context<Page>) -> AnyElement {
    let Showing {
        qr,
        seconds,
        sign_in_only,
        copied,
    } = shown;
    let copy = action_button(
        "copy-phone-link",
        Intent::Neutral,
        Some(IconName::Copy),
        "Copy link",
    )
    .on_click(cx.listener(|page, _, _, cx| {
        page.phone.update(cx, |pairings, cx| pairings.copy(cx));
    }));
    h_flex()
        .gap_4()
        .items_start()
        .children(qr.map(|qr| {
            div()
                .id("phone-pairing-qr")
                .test_support()
                .flex_none()
                .child(img(qr).size_56())
        }))
        .child(
            v_flex()
                .min_w_0()
                .gap_2()
                .child(fields::note(tokens, SCAN))
                .child(fields::note(tokens, super::phone::countdown(seconds)))
                .child(h_flex().child(copy))
                .children(copied.then(|| fields::note(tokens, COPIED)))
                .children(sign_in_only.then(|| fields::note(tokens, SIGN_IN_ONLY))),
        )
        .into_any_element()
}

fn unconfirmed(tokens: &Tokens, cx: &mut Context<Page>) -> AnyElement {
    v_flex()
        .gap_2()
        .child(fields::note(
            tokens,
            "Couldn't confirm whether the invite was used. Check your connection, then check again.",
        ))
        .child(
            h_flex()
                .gap_2()
                .child(
                    action_button(
                        "check-phone-invite",
                        Intent::Primary,
                        Some(IconName::RefreshCw),
                        "Check again",
                    )
                    .on_click(cx.listener(|page, _, _, cx| {
                        page.phone.update(cx, |pairings, cx| pairings.recheck(cx));
                    })),
                )
                .child(
                    action_button(
                        "renew-phone-invite",
                        Intent::Neutral,
                        Some(IconName::Plus),
                        "Create a new invite",
                    )
                    .on_click(cx.listener(|page, _, _, cx| page.restart_phone_pairing(cx))),
                ),
        )
        .into_any_element()
}

fn retry(
    tokens: &Tokens,
    message: &str,
    icon: IconName,
    action: &str,
    cx: &mut Context<Page>,
) -> AnyElement {
    v_flex()
        .gap_2()
        .child(fields::note(tokens, message.to_owned()))
        .child(
            h_flex().child(
                action_button(
                    "renew-phone-invite",
                    Intent::Primary,
                    Some(icon),
                    action.to_owned(),
                )
                .on_click(cx.listener(|page, _, _, cx| page.start_phone_pairing(cx))),
            ),
        )
        .into_any_element()
}

/// The pairing link as a QR code, drawn once per invite.
pub(super) fn qr_image(link: &Secret) -> Option<Arc<Image>> {
    let svg = qrcode::QrCode::new(link.expose())
        .ok()?
        .render::<qrcode::render::svg::Color>()
        .build();
    Some(Arc::new(Image::from_bytes(
        ImageFormat::Svg,
        svg.into_bytes(),
    )))
}

#[cfg(test)]
mod tests;
