//! Navigation from decision links. The shell opens issues, documents and
//! pull requests through the appropriate contract, and Decisions opens
//! related decisions in its own reading view.

use gpui_kit::{App, Context, Window};
use subspace_api_client::documents::DocumentLink;
use subspace_framework::contracts::decisions::{self, OpenDecision};
use subspace_framework::contracts::github::OpenPullRequest;
use subspace_framework::contracts::issues::{
    CurrentScope, IssueScope, recognition::ReferenceRecognizer,
};
use subspace_framework::dashboard::contracts::{self, BoardContracts, Declaration, MessageKey};
use subspace_framework::dashboard::{BoardNavigation, DashboardEvent, Toast};

use crate::{Decisions, ID, page};

pub(crate) const CONTRACTS: BoardContracts = BoardContracts::new(&[
    Declaration::requests::<CurrentScope>(),
    Declaration::requests::<OpenPullRequest>(),
    Declaration::responds::<OpenDecision>(),
]);

pub(crate) fn prose_issues(cx: &mut App) -> ReferenceRecognizer {
    let scope = contracts::request(ID, &CurrentScope, cx).ok().flatten();
    ReferenceRecognizer::new(
        scope
            .iter()
            .flat_map(|scope| scope.project_keys.iter().map(String::as_str)),
        [],
    )
}

/// The address the answering Space opens for `identifier`, bound to its
/// profile, or none when the scope does not recognise the identifier.
pub(crate) fn address(scope: &IssueScope, identifier: &str) -> Option<String> {
    let url = format!(
        "{}/v1/issues/{identifier}",
        scope.api_origin.trim_end_matches('/')
    );
    scope.navigation_url(&url)
}

/// Why an issue did not open.
pub(crate) fn unavailable(identifier: &str) -> String {
    format!("{identifier} can't open here. Turn on Issues in Settings and sign in, then try again.")
}

/// Shows issue `identifier` in the Space that answers for issues, or says
/// why it can't. Nothing opens once the decision it was listed under was
/// read for an account that is no longer signed in.
pub(crate) fn open(identifier: &str, decisions: &mut Decisions, cx: &mut Context<Decisions>) {
    if decisions.follow_account(cx) {
        return;
    }
    let scope = contracts::request(ID, &CurrentScope, cx).ok().flatten();
    let event = match scope.and_then(|scope| address(&scope, identifier)) {
        Some(url) => DashboardEvent::Navigate(BoardNavigation {
            responder: MessageKey::request::<CurrentScope>(),
            url: url.into(),
            // Back in Issues returns to the open decision, or to the
            // decision selected in the list.
            origin: page::issue_origin(decisions),
        }),
        None => DashboardEvent::Toast(Toast::info(unavailable(identifier))),
    };
    cx.emit(event);
}

pub(crate) fn document_action(
    cx: &Context<Decisions>,
) -> impl Fn(&DocumentLink, &mut Window, &mut App) + Clone + use<> {
    let owner = cx.weak_entity();
    move |link, _, cx| {
        _ = owner.update(cx, |this, cx| open_document(link, this, cx));
    }
}

pub(crate) fn prose_action(
    cx: &Context<Decisions>,
) -> impl Fn(&str, &mut Window, &mut App) -> bool + use<> {
    let owner = cx.weak_entity();
    move |url, _, cx| {
        owner
            .update(cx, |this, cx| follow_prose_link(url, this, cx))
            .unwrap_or(true)
    }
}

fn follow_prose_link(url: &str, board: &mut Decisions, cx: &mut Context<Decisions>) -> bool {
    if board.follow_account(cx) {
        return true;
    }
    if let Some(link) = DocumentLink::from_url(url) {
        open_document(&link, board, cx);
    } else if let Some(identifier) = url.strip_prefix(page::references::ISSUE_SCHEME) {
        open(identifier, board, cx);
    } else if let Some(identifier) = decisions::from_link(url) {
        board.open_decision(identifier, cx);
    } else if let Some(mut navigation) = contracts::github::pull_request_navigation(url)
        && contracts::navigation_target(ID, navigation.responder, cx).is_some()
    {
        navigation.origin = page::issue_origin(board);
        cx.emit(DashboardEvent::Navigate(navigation));
    } else {
        return false;
    }
    true
}

fn open_document(link: &DocumentLink, decisions: &mut Decisions, cx: &mut Context<Decisions>) {
    if decisions.follow_account(cx) {
        return;
    }
    if contracts::request(ID, &CurrentScope, cx)
        .ok()
        .flatten()
        .is_none()
    {
        cx.emit(DashboardEvent::Toast(Toast::info(unavailable(
            &link.identifier,
        ))));
        return;
    }
    cx.emit(DashboardEvent::Navigate(BoardNavigation {
        responder: MessageKey::request::<CurrentScope>(),
        url: link.url().into(),
        origin: page::issue_origin(decisions),
    }));
}

#[cfg(test)]
mod tests {
    use subspace_framework::contracts::issues::IssueScope;

    use super::{address, unavailable};

    fn scope() -> IssueScope {
        IssueScope::new("subspace-api", "Subspace API", "http://127.0.0.1:3000/api")
            .with_project_keys(["NAV", "WARP"])
    }

    #[test]
    fn a_linked_issue_opens_at_its_address_in_the_answering_scope() {
        assert_eq!(
            address(&scope(), "NAV-2").as_deref(),
            Some("http://127.0.0.1:3000/api/v1/issues/NAV-2?profile=subspace-api")
        );
    }

    #[test]
    fn an_issue_outside_the_scope_does_not_open() {
        assert_eq!(address(&scope(), "OPS-1"), None);
        assert!(unavailable("OPS-1").starts_with("OPS-1 can't open here."));
    }
}
