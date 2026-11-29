//! Administrator form for a new member’s first device invite.
use super::{InviteNetwork, Page, invite::Recipient};
use gpui_kit::component::{
    Disableable as _, h_flex,
    input::{InputEvent, InputState},
    v_flex,
};
use gpui_kit::{
    AppContext as _, Context, Entity, IntoElement, ParentElement as _, Styled as _, Subscription,
    Window,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    fields::{self, FieldLayout, LabelledInput},
};

pub(super) struct Draft {
    name: Entity<InputState>,
    email: Entity<InputState>,
    _subscriptions: [Subscription; 2],
}

impl Draft {
    fn new(window: &mut Window, cx: &mut Context<Page>) -> Self {
        let name = cx.new(|cx| InputState::new(window, cx));
        let email = cx.new(|cx| InputState::new(window, cx));
        let subscriptions = [
            cx.subscribe(&name, |_, _, _: &InputEvent, cx| cx.notify()),
            cx.subscribe(&email, |_, _, _: &InputEvent, cx| cx.notify()),
        ];
        Self {
            name,
            email,
            _subscriptions: subscriptions,
        }
    }

    pub(super) fn set_disabled(&self, disabled: bool, cx: &mut Context<Page>) {
        for input in [&self.name, &self.email] {
            input.update(cx, |state, cx| state.set_disabled(disabled, cx));
        }
    }

    fn recipient(&self, cx: &Context<Page>) -> Option<Recipient> {
        let name = self.name.read(cx).value();
        let name = name.trim();
        let email = self.email.read(cx).value();
        let email = email.trim();
        (!name.is_empty()).then(|| Recipient::NewMember {
            name: name.to_owned(),
            email: (!email.is_empty()).then(|| email.to_owned()),
        })
    }
}

impl Page {
    pub(super) fn new_member_section(
        &self,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> gpui_kit::AnyElement {
        let busy = self.working || self.loading;
        let available = !busy && !matches!(self.invite_network, InviteNetwork::Unavailable);
        if let Some(draft) = &self.new_member {
            return member_form(draft, tokens, available, busy, cx).into_any_element();
        }
        let open = action_button(
            "invite-new-member",
            Intent::Quiet,
            None,
            "Invite new member…",
        )
        .disabled(!available)
        .on_click(cx.listener(|this, _, window, cx| {
            this.new_member = Some(Draft::new(window, cx));
            cx.notify();
        }));
        h_flex().child(open).into_any_element()
    }
}

fn member_form(
    draft: &Draft,
    tokens: &Tokens,
    available: bool,
    busy: bool,
    cx: &mut Context<Page>,
) -> impl IntoElement + use<> {
    let save = action_button("save-member-invite", Intent::Primary, None, "Save invite…")
        .disabled(!available || draft.recipient(cx).is_none())
        .on_click(cx.listener(|page, _, window, cx| {
            if let Some(target) = page
                .new_member
                .as_ref()
                .and_then(|draft| draft.recipient(cx))
            {
                page.save_invite(target, window, cx);
            }
        }));
    let cancel = action_button("cancel-member-invite", Intent::Quiet, None, "Cancel")
        .disabled(busy)
        .on_click(cx.listener(|page, _, _, cx| {
            page.new_member = None;
            cx.notify();
        }));
    v_flex()
        .gap_2()
        .children(
            [
                (&draft.name, "Display name"),
                (&draft.email, "Email (optional)"),
            ]
            .map(|(state, label)| {
                fields::labelled_input(
                    LabelledInput::new(state, label, FieldLayout::Stacked),
                    tokens,
                )
            }),
        )
        .child(h_flex().gap_2().child(save).child(cancel))
}
