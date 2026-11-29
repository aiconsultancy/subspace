//! The verified Actions identity and repository selection currently allowed
//! to serve persistent search results.

use std::{collections::HashSet, sync::Mutex};

use gpui_kit::{App, AppContext as _, Entity, Global, Subscription};
use subspace_framework::agent_tools::{ToolEnvironment, ToolHost};
use subspace_framework::client_github::Client;
use subspace_framework::dashboard::full_text::{Document, Scope};
use subspace_framework::dashboard::github_sign_in::{self, SignInEvent};
use subspace_framework::dashboard::prefs::Prefs;

use super::{BOARD, Store};

#[derive(Default)]
struct Visibility {
    turn: u64,
    live: bool,
    preferred: Option<String>,
    scope: Option<Scope>,
    repos: Vec<String>,
    signed_out: HashSet<String>,
}

static ACTIVE: Mutex<Option<Visibility>> = Mutex::new(None);

pub(crate) fn register(environment: &ToolEnvironment) {
    if let Some(service) = &environment.search {
        let desktop = environment.host == ToolHost::App;
        let _ = service.set_hidden_scoped(BOARD, move |scope, document| {
            !desktop || !visible(scope, document)
        });
    }
}

struct Watch {
    _prefs: Subscription,
    _sign_in: Option<Subscription>,
}

struct Background {
    _watch: Entity<Watch>,
}
impl Global for Background {}

pub(crate) fn start(cx: &mut App) {
    rebind(cx);
    let watch = cx.new(|cx| Watch {
        _prefs: cx.observe_global::<Prefs>(|_, cx| {
            let chosen = crate::load::saved_account(cx);
            if tool_account().is_ok_and(|(_, current)| current != chosen) {
                rebind(cx);
            }
        }),
        _sign_in: github_sign_in::shared(cx).map(|sign_in| {
            cx.subscribe(&sign_in, |_: &mut Watch, _, event: &SignInEvent, cx| {
                note_account_event(event);
                rebind(cx);
            })
        }),
    });
    cx.set_global(Background { _watch: watch });
}

pub(crate) fn stop(cx: &mut App) {
    if let Ok(mut active) = ACTIVE.lock()
        && let Some(visibility) = active.as_mut()
    {
        visibility.live = false;
        visibility.rebind(&[]);
    }
    if cx.has_global::<Background>() {
        cx.remove_global::<Background>();
    }
}

fn note_account_event(event: &SignInEvent) {
    let Ok(mut active) = ACTIVE.lock() else {
        return;
    };
    let visibility = active.get_or_insert_with(Visibility::default);
    match event {
        SignInEvent::SignedOut(login) => visibility.signed_out.insert(login.to_lowercase()),
        SignInEvent::SignedIn(login) => visibility.signed_out.remove(&login.to_lowercase()),
    };
}

fn rebind(cx: &mut App) {
    use subspace_framework::dashboard::{full_text_service, repositories, services};
    let chosen = crate::load::saved_account(cx);
    let turn = select_account(chosen.clone(), &repositories::favourites(cx));
    let (Some(source), Some(services)) = (full_text_service(cx), services(cx)) else {
        return;
    };
    let client = Client::new(services.credentials.clone());
    cx.background_executor()
        .spawn(async move {
            if source.policy(BOARD).is_ok_and(|policy| policy.enabled)
                && let Ok(accounts) = client.accounts()
                && let Some(login) = accounts.pick(chosen.as_deref())
            {
                Store::bind(Some(source), &client, &login, turn);
            }
        })
        .detach();
}

pub(crate) fn turn(repos: &[String]) -> u64 {
    if let Ok(active) = ACTIVE.lock()
        && let Some(current) = active.as_ref().filter(|active| active.repos == repos)
    {
        return current.turn;
    }
    reset(repos)
}

pub(crate) fn reset(repos: &[String]) -> u64 {
    let Ok(mut active) = ACTIVE.lock() else {
        return 0;
    };
    active.get_or_insert_with(Visibility::default).rebind(repos)
}

pub(crate) fn select_account(chosen: Option<String>, repos: &[String]) -> u64 {
    let Ok(mut active) = ACTIVE.lock() else {
        return 0;
    };
    let visibility = active.get_or_insert_with(Visibility::default);
    visibility.live = true;
    visibility.preferred = chosen;
    visibility.rebind(repos)
}

const UNAVAILABLE: &str = "The Actions account has changed or is unavailable.";

pub(crate) fn tool_account() -> Result<(u64, Option<String>), String> {
    let active = ACTIVE.lock().map_err(|_| UNAVAILABLE)?;
    active
        .as_ref()
        .filter(|current| current.live)
        .map(|current| (current.turn, current.preferred.clone()))
        .ok_or_else(|| UNAVAILABLE.into())
}

pub(crate) fn check_tool_account(turn: u64, login: &str) -> Result<(), String> {
    let active = ACTIVE.lock().map_err(|_| UNAVAILABLE)?;
    let current = active.as_ref().is_some_and(|current| {
        current.live
            && current.turn == turn
            && !current.signed_out.contains(&login.to_lowercase())
            && current
                .preferred
                .as_ref()
                .is_none_or(|preferred| preferred.eq_ignore_ascii_case(login))
    });
    current.then_some(()).ok_or_else(|| UNAVAILABLE.into())
}

impl Visibility {
    fn rebind(&mut self, repos: &[String]) -> u64 {
        self.turn = self.turn.wrapping_add(1);
        self.scope = None;
        self.repos = repos.to_vec();
        self.turn
    }
}

pub(super) fn visible(scope: &Scope, document: &Document) -> bool {
    includes(scope, document.parent_id.as_deref())
}

pub(super) fn includes(scope: &Scope, parent: Option<&str>) -> bool {
    ACTIVE.lock().is_ok_and(|active| {
        active.as_ref().is_some_and(|active| {
            active.scope.as_ref() == Some(scope)
                && parent.is_some_and(|parent| active.repos.iter().any(|repo| repo == parent))
        })
    })
}

pub(super) fn confirm(turn: u64, login: &str, scope: &Scope) -> Option<bool> {
    let mut active = ACTIVE.lock().ok()?;
    let visibility = active.as_mut().filter(|active| {
        active.turn == turn && !active.signed_out.contains(&login.to_lowercase())
    })?;
    let changed = visibility.scope.as_ref() != Some(scope);
    visibility.scope = Some(scope.clone());
    Some(changed)
}

pub(super) fn holds(turn: u64, scope: &Scope) -> bool {
    ACTIVE.lock().is_ok_and(|active| {
        active
            .as_ref()
            .is_some_and(|active| active.turn == turn && active.scope.as_ref() == Some(scope))
    })
}
