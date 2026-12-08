use super::{Page, phone};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, Image, ImageFormat, IntoElement, ParentElement as _, Styled as _, img,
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

impl Page {
    pub(super) fn phone_section(
        &self,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let close = action_button(
            "close-phone-pairing",
            Intent::Quiet,
            Some(IconName::X),
            "Close",
        )
        .on_click(cx.listener(|page, _, _, cx| {
            page.close_phone_pairing(cx);
            cx.notify();
        }));
        v_flex()
            .gap_2()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(fields::heading("Pair a phone or tablet", cx))
                    .child(close),
            )
            .child(self.phone_content(tokens, cx))
    }

    fn phone_content(&self, tokens: &Tokens, cx: &mut Context<Self>) -> AnyElement {
        match self.phone.state() {
            phone::State::Closed => v_flex().into_any_element(),
            phone::State::Creating => {
                fields::note(tokens, "Creating a pairing invite…").into_any_element()
            }
            phone::State::Showing(shown) => self.phone_showing(shown, tokens, cx),
            phone::State::Expired => retry(
                tokens,
                "This invite has expired.",
                "Create a new invite",
                cx,
            ),
            phone::State::Paired { label } => fields::note(
                tokens,
                format!(
                    "Paired with {}.",
                    label.as_deref().unwrap_or("an unnamed device")
                ),
            )
            .into_any_element(),
            phone::State::Failed(failure) => retry(tokens, failure.message(), "Try again", cx),
        }
    }

    fn phone_showing(
        &self,
        shown: &phone::Shown,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let seconds = self
            .phone
            .remaining_seconds(phone::unix_now())
            .unwrap_or_default();
        let copy = action_button(
            "copy-phone-link",
            Intent::Neutral,
            Some(IconName::Copy),
            "Copy link",
        )
        .on_click(cx.listener(|page, _, _, cx| page.copy_phone_link(cx)));
        h_flex()
            .gap_4()
            .items_start()
            .children(
                self.phone_qr
                    .clone()
                    .map(|qr| img(qr).size_56().flex_none()),
            )
            .child(
                v_flex()
                    .min_w_0()
                    .gap_2()
                    .child(fields::note(tokens, SCAN))
                    .child(fields::note(tokens, phone::countdown(seconds)))
                    .child(h_flex().child(copy))
                    .children(
                        shown
                            .sign_in_only
                            .then(|| fields::note(tokens, SIGN_IN_ONLY)),
                    ),
            )
            .into_any_element()
    }
}

fn retry(tokens: &Tokens, message: &str, action: &str, cx: &mut Context<Page>) -> AnyElement {
    v_flex()
        .gap_2()
        .child(fields::note(tokens, message.to_owned()))
        .child(
            h_flex().child(
                action_button(
                    "renew-phone-invite",
                    Intent::Primary,
                    None,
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
