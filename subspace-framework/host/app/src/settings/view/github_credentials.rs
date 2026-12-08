//! One Settings-owned GitHub draft. Application › Account shows it in full:
//! the GitHub accounts that sign in and out at once, the active account and,
//! under Advanced, the token. Each Space or extension page that uses GitHub
//! shows one line instead: the active account and a way to Account.

use gpui_kit::component::collapsible::Collapsible;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, Context, Div, ElementId, InteractiveElement as _, IntoElement as _,
    ParentElement as _, Role, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _,
    div,
};
use subspace_core::credentials::AccountSource;
use subspace_dashboard::action::{Intent, action_button};
use subspace_dashboard::github_sign_in::{self, Phase};
use subspace_dashboard::icon_button::IconButton;
use subspace_dashboard::settings::ConnectionField;
use subspace_dashboard::{Tokens, anchored};
use subspace_lucide::IconName;

use super::{Settings, heading, help, labelled, note, text};
use crate::settings::{extensions, form::GITHUB_TOKEN};

/// Whether an included Space or extension uses the shared GitHub draft, so
/// Application › Account holds it.
pub(in crate::settings) fn used(
    boards: &[crate::BoardRegistration],
    extensions: &[crate::SettingsExtension],
) -> bool {
    boards.iter().any(|board| {
        board
            .connection_settings()
            .fields()
            .contains(&ConnectionField::GitHubCredentials)
    }) || extensions
        .iter()
        .any(crate::SettingsExtension::has_github_credentials)
}

/// The GitHub section of Application › Account. Sign-in and sign-out apply
/// at once; the active account and the token are Settings drafts until Save.
pub(super) fn account_section(
    settings: &Settings,
    tokens: &Tokens,
    cx: &mut Context<Settings>,
) -> impl gpui_kit::IntoElement + use<> {
    let placeholder = if settings.github.found() {
        text::PICK_ACCOUNT
    } else {
        text::NO_ACCOUNTS
    };
    v_flex()
        .id("settings-github")
        .test_support()
        .gap_3()
        .child(heading(text::GITHUB, cx))
        .child(accounts(settings, tokens, cx))
        .child(labelled(
            text::ACTIVE_ACCOUNT,
            anchored::select(&settings.account)
                .id("settings-github-account")
                .accessibility_label("GitHub account")
                .placeholder(placeholder),
        ))
        .child(note(
            tokens,
            if subspace_chat::COPILOT_BUILT_IN {
                help::GH_ACCOUNT
            } else {
                help::GH_ACCOUNT_NO_COPILOT
            },
        ))
        .child(advanced(settings, tokens, cx))
}

/// The token, which overrides the accounts, behind a disclosure.
fn advanced(settings: &Settings, tokens: &Tokens, cx: &mut Context<Settings>) -> Collapsible {
    let open = settings.github.advanced;
    Collapsible::new()
        .open(open)
        // The row keeps the disclosure at the leading edge, under the labels.
        .child(
            h_flex().child(
                IconButton::new("settings-github-advanced")
                    .focus_on_click()
                    .justify_start()
                    .text_color(tokens.muted)
                    .rounded(tokens.control_radius)
                    .icon(if open {
                        IconName::ChevronDown
                    } else {
                        IconName::ChevronRight
                    })
                    .label(text::ADVANCED)
                    .accessibility_label(text::ADVANCED)
                    .aria_expanded(open)
                    .on_click(
                        cx.listener(|settings, _, _, cx| settings.toggle_github_advanced(cx)),
                    ),
            ),
        )
        .content(
            v_flex()
                .gap_3()
                .pt_1()
                .child(settings.token_field(GITHUB_TOKEN, false, tokens, cx))
                .child(note(tokens, help::GH_TOKEN)),
        )
}

/// The one line a Space or extension page shows for GitHub: the active
/// account (the Settings draft, so a choice not yet saved shows too) and a
/// button to Application › Account, where GitHub is signed in.
pub(super) fn summary(settings: &Settings, tokens: &Tokens, cx: &mut Context<Settings>) -> Div {
    let active = active_account(settings, cx);
    let saved_token = settings.file.token_present("github");
    let account = match (saved_token, &active) {
        (true, _) => h_flex().child("Using saved token"),
        (false, Some(login)) => h_flex()
            .gap_2()
            .min_w_0()
            .child(div().min_w_0().text_color(tokens.fg).child(login.clone()))
            .child(
                div()
                    .text_color(tokens.muted)
                    .child(settings.github.accounts.source(login).label()),
            ),
        (false, None) => h_flex()
            .min_w_0()
            .text_color(tokens.muted)
            .child(text::NO_ACTIVE_ACCOUNT),
    };
    let open = action_button(
        "settings-github-open-account",
        Intent::Neutral,
        Some(IconName::KeyRound),
        text::OPEN_ACCOUNT,
    )
    .on_click(cx.listener(|settings, _, _, cx| settings.select_account_page(cx)));
    labelled(
        text::GITHUB_ACCOUNT,
        h_flex()
            .id("settings-github-summary")
            .test_support()
            .role(Role::Group)
            .aria_label(if saved_token {
                "GitHub uses a saved token".into()
            } else {
                summary_label(active.as_deref())
            })
            .w_full()
            .gap_3()
            .min_h_6()
            .child(div().flex_1().min_w_0().child(account))
            .child(open),
    )
    .child(note(tokens, help::GH_SUMMARY))
}

/// The summary's accessible name: what it shows, in words.
fn summary_label(active: Option<&str>) -> String {
    match active {
        Some(login) => format!("GitHub account {login}"),
        None => format!("GitHub account, {}", text::NO_ACTIVE_ACCOUNT.to_lowercase()),
    }
}

/// The active account the Account page's select holds now.
fn active_account(settings: &Settings, cx: &App) -> Option<String> {
    settings.account.read(cx).selected_value().cloned()
}

/// Each account with where its token comes from, Sign out for signed-in
/// ones, then Sign in with GitHub and the running sign-in's status. An app
/// without an OAuth App offers neither Sign in nor Sign out.
fn accounts(settings: &Settings, tokens: &Tokens, cx: &mut Context<Settings>) -> Div {
    let offered = settings.github.sign_in.is_some();
    let rows: Vec<AnyElement> = settings
        .github
        .accounts
        .logins
        .iter()
        .map(|login| {
            let source = settings.github.accounts.source(login);
            account_row(login, source, offered, tokens, cx)
        })
        .collect();
    let (empty_help, accounts_help) = if offered {
        (help::GH_NO_ACCOUNTS, help::GH_ACCOUNTS)
    } else {
        (help::GH_NO_CLI_ACCOUNTS, help::GH_CLI_ACCOUNTS)
    };
    let empty = rows.is_empty().then(|| note(tokens, empty_help));
    labelled(
        text::GITHUB_ACCOUNTS,
        v_flex()
            .id("settings-github-accounts")
            .test_support()
            .role(Role::Group)
            .aria_label(text::GITHUB_ACCOUNTS)
            .w_full()
            .gap_1()
            .children(rows)
            .children(empty),
    )
    .children(sign_in_controls(settings, tokens, cx))
    .child(note(tokens, accounts_help))
}

/// Sign in with GitHub and the running sign-in's status, when the app
/// offers it.
fn sign_in_controls(
    settings: &Settings,
    tokens: &Tokens,
    cx: &mut Context<Settings>,
) -> Vec<AnyElement> {
    let Some(shared) = settings.github.sign_in.as_ref() else {
        return Vec::new();
    };
    let phase = shared.read(cx).phase().clone();
    let busy = !matches!(phase, Phase::Idle | Phase::Failed(_));
    let sign_in = github_sign_in::sign_in_button("settings-github-sign-in", busy)
        .on_click(cx.listener(|settings, _, _, cx| settings.start_sign_in(cx)));
    let cancel = cx.listener(|settings, _, _, cx| settings.cancel_sign_in(cx));
    let status = github_sign_in::status("settings-github-sign-in", &phase, tokens, cancel, cx);
    std::iter::once(h_flex().child(sign_in).into_any_element())
        .chain(status)
        .collect()
}

/// One account row, with Sign out for an account signed in here when the
/// app offers Sign in with GitHub.
fn account_row(
    login: &str,
    source: AccountSource,
    offered: bool,
    tokens: &Tokens,
    cx: &mut Context<Settings>,
) -> AnyElement {
    let source_colour = match source {
        AccountSource::SignInExpired => tokens.yellow,
        AccountSource::SignedIn | AccountSource::GitHubCli => tokens.muted,
    };
    let sign_out = offered && source != AccountSource::GitHubCli;
    let name = login.to_owned();
    h_flex()
        .id(ElementId::Name(
            format!("settings-github-account:{login}").into(),
        ))
        .test_support()
        .gap_2()
        .min_h_6()
        .child(
            div()
                .flex_1()
                .min_w_0()
                .text_color(tokens.fg)
                .child(login.to_owned()),
        )
        .child(div().text_color(source_colour).child(source.label()))
        .children(sign_out.then(|| {
            action_button(
                ElementId::Name(format!("settings-github-sign-out:{login}").into()),
                Intent::Neutral,
                Some(IconName::LogOut),
                "Sign out",
            )
            .on_click(cx.listener(move |settings, _, _, cx| settings.sign_out(name.clone(), cx)))
        }))
        .into_any_element()
}

pub(super) fn extension_page(
    settings: &Settings,
    id: &str,
    tokens: &Tokens,
    cx: &mut Context<Settings>,
) -> AnyElement {
    let Some((_, view)) = settings
        .extensions
        .iter()
        .find(|(extension, _)| *extension == id)
    else {
        return div().into_any_element();
    };
    if !extensions::registrations(cx)
        .iter()
        .any(|extension| extension.id == id && extension.has_github_credentials())
    {
        return view.clone().into_any_element();
    }
    v_flex()
        .gap_4()
        .child(summary(settings, tokens, cx))
        .child(view.clone())
        .into_any_element()
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod sign_in_tests;
