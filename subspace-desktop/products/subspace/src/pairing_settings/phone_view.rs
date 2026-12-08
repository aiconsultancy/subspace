use super::{Page, phone};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    Context, Image, ImageFormat, IntoElement, ParentElement as _, Styled as _, div, img,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    fields,
};
use subspace_framework::lucide::IconName;

impl Page {
    pub(super) fn phone_section(
        &self,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let close = action_button("close-phone-pairing", Intent::Quiet, None, "Close")
            .on_click(cx.listener(|page, _, _, cx| page.close_phone_pairing(cx)));
        v_flex()
            .gap_2()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(fields::heading("Pair a phone or tablet", cx))
                    .child(close),
            )
            .child(phone_content(self, tokens, cx))
    }
}

fn phone_content(page: &Page, tokens: &Tokens, cx: &mut Context<Page>) -> impl IntoElement + use<> {
    use phone::State;

    match &page.phone {
        State::Creating => fields::note(tokens, "Creating a pairing invite…").into_any_element(),
        State::Showing { link, .. } => phone_showing(page, link, tokens, cx).into_any_element(),
        State::Expired => v_flex()
            .gap_2()
            .child(fields::note(tokens, "Pairing invite expired."))
            .child(
                action_button(
                    "renew-phone-invite",
                    Intent::Primary,
                    None,
                    "Create a new invite",
                )
                .on_click(cx.listener(|page, _, _, cx| page.renew_phone_invite(cx))),
            )
            .into_any_element(),
        State::Paired { .. } => fields::note(
            tokens,
            format!("Paired with {}.", page.phone.label().unwrap_or("device")),
        )
        .into_any_element(),
        State::Failed { .. } => v_flex()
            .gap_2()
            .child(fields::note(
                tokens,
                page.phone
                    .error()
                    .unwrap_or("Could not create a pairing invite."),
            ))
            .child(
                action_button("retry-phone-invite", Intent::Primary, None, "Try again")
                    .on_click(cx.listener(|page, _, _, cx| page.renew_phone_invite(cx))),
            )
            .into_any_element(),
        State::Cancelled => div().into_any_element(),
    }
}

fn phone_showing(
    page: &Page,
    link: &subspace_framework::core::Secret,
    tokens: &Tokens,
    cx: &mut Context<Page>,
) -> impl IntoElement + use<> {
    let svg = qrcode::QrCode::new(link.expose())
        .map(|code| code.render::<qrcode::render::svg::Color>().build())
        .unwrap_or_default();
    let image = Image::from_bytes(ImageFormat::Svg, svg.into_bytes());
    let seconds = page
        .phone
        .remaining_seconds(phone::unix_now())
        .unwrap_or_default();
    let countdown = format!("Invite expires in {}:{:02}.", seconds / 60, seconds % 60);
    v_flex()
        .gap_2()
        .child(img(std::sync::Arc::new(image)).size_48())
        .child(fields::note(tokens, &countdown))
        .child(
            action_button(
                "copy-phone-link",
                Intent::Neutral,
                Some(IconName::Copy),
                "Copy link",
            )
            .on_click(cx.listener(|page, _, _, cx| page.copy_phone_link(cx))),
        )
        .children(
            matches!(page.invite_network, super::InviteNetwork::Separate).then(|| {
                fields::note(
                    tokens,
                    "The phone or tablet must already reach the private network.",
                )
            }),
        )
}
