//! Decision chips open the workspace's decision page. The passive hover
//! card uses an account-scoped cache of visible decisions.

use std::time::{Duration, Instant};

use gpui_kit::base::TestTextExt as _;
use gpui_kit::component::{ActiveTheme as _, h_flex, v_flex};
use gpui_kit::{
    AnyView, App, AppContext as _, AsyncApp, Context, InteractiveElement as _, IntoElement,
    ParentElement as _, Render, StatefulInteractiveElement as _, Styled as _, Subscription, Task,
    TestSupportExt as _, WeakEntity, Window, div, rems,
};
use subspace_api_client::model::DecisionStatus;
use subspace_api_client::reference_cards::{Answer, DecisionCard};
use subspace_api_client::{Client, Error};
use subspace_client_irc::BufferKey;
use subspace_framework::contracts::decisions::{self, OpenDecision};
use subspace_framework::dashboard::contracts::{self, MessageKey};
use subspace_framework::dashboard::reference_card::{self, Treatment};
use subspace_framework::dashboard::{BoardNavigation, DashboardEvent, Tokens, Tone};
use subspace_framework::lucide::{IconName, SvgIcon};

use crate::{ID, Irc, back, hub::Hub};

const CAPABILITY_RETRY: Duration = Duration::from_secs(60);
const PERSON_RETRY: Duration = Duration::from_secs(20);
const CARD_WIDTH_REM: f32 = 320. / subspace_framework::dashboard::density::REFERENCE_REM;

mod cache;
pub(crate) use cache::want;

/// One observation belongs to the account and origin that read it.
struct Observation {
    client: Option<Client>,
    supported: bool,
    /// Whether the account is known to be a person, who can answer a question.
    person: bool,
    checked: Instant,
}

#[derive(Default)]
pub(crate) struct Support {
    observed: Option<Observation>,
    read: Option<Task<()>>,
    cards: cache::Cards,
}

impl Support {
    pub(crate) fn client(&self) -> Option<&Client> {
        self.observed
            .as_ref()
            .filter(|observed| observed.supported)?
            .client
            .as_ref()
            .filter(|client| !client.account_changed())
    }

    pub(crate) fn is_person(&self) -> bool {
        let observed = self.observed.as_ref();
        observed.is_some_and(|observed| observed.person)
    }

    pub(crate) fn probe(
        &mut self,
        connect: impl FnOnce() -> Result<Client, Error> + Send + 'static,
        cx: &mut Context<Hub>,
    ) {
        if self
            .observed
            .as_ref()
            .and_then(|observation| observation.client.as_ref())
            .is_some_and(Client::account_changed)
        {
            self.observed = None;
            self.read = None;
            self.cards = cache::Cards::default();
            cx.notify();
        }
        if self.read.is_some() || self.not_due() {
            return;
        }
        let read = cx.background_spawn(async move {
            let client = connect().ok();
            let supported = client
                .as_ref()
                .is_some_and(|client| client.supports_decision_identifiers() == Ok(true));
            Observation {
                client,
                supported,
                person: false,
                checked: Instant::now(),
            }
        });
        self.read = Some(cx.spawn(async move |hub, cx| {
            let observed = read.await;
            let client = observed.client.clone().filter(|_| observed.supported);
            _ = hub.update(cx, |hub, cx| {
                hub.decision_support.observed = Some(observed);
                hub.decision_support.cards = cache::Cards::default();
                cx.notify();
            });
            // The links do not wait for this, which can take long.
            let person = match client {
                Some(client) => is_person(client, cx).await,
                None => false,
            };
            _ = hub.update(cx, |hub, cx| {
                hub.decision_support.read = None;
                if let Some(observed) = &mut hub.decision_support.observed {
                    observed.person = person;
                }
                cx.notify();
            });
        }));
    }

    fn not_due(&self) -> bool {
        self.observed.as_ref().is_some_and(|observed| {
            let account_changed = observed
                .client
                .as_ref()
                .is_some_and(Client::account_changed);
            !account_changed
                && (observed.supported || observed.checked.elapsed() < CAPABILITY_RETRY)
        })
    }
}

/// Whether the account of `client` is a person. Asks until the API tells.
async fn is_person(client: Client, cx: &mut AsyncApp) -> bool {
    while !client.account_changed() {
        let reader = client.clone();
        if let Ok(me) = cx.background_spawn(async move { reader.me() }).await {
            return me.kind == "human";
        }
        cx.background_executor().timer(PERSON_RETRY).await;
    }
    false
}

pub(crate) fn available(hub: &Hub, cx: &App) -> bool {
    hub.decision_support.client().is_some()
        && contracts::navigation_target(ID, MessageKey::request::<OpenDecision>(), cx).is_some()
}

pub(crate) fn open(
    board: &Irc,
    identifier: &str,
    buffer: Option<&BufferKey>,
    cx: &mut Context<Irc>,
) {
    if board
        .hub
        .as_ref()
        .is_some_and(|hub| available(hub.read(cx), cx))
        && let Some(url) = decisions::link(identifier)
    {
        cx.emit(DashboardEvent::Navigate(BoardNavigation {
            responder: MessageKey::request::<OpenDecision>(),
            url: url.into(),
            origin: buffer.and_then(back::place),
        }));
    }
}

struct Preview {
    identifier: String,
    hub: WeakEntity<Hub>,
    _observation: Option<Subscription>,
}

pub(crate) fn tooltip(identifier: &str, hub: WeakEntity<Hub>, cx: &mut App) -> AnyView {
    let identifier = identifier.to_owned();
    if let Some(hub) = hub.upgrade() {
        hub.update(cx, |hub, cx| {
            cache::read(hub, identifier.clone(), cx);
        });
    }
    cx.new(|cx| Preview {
        identifier,
        _observation: hub
            .upgrade()
            .map(|hub| cx.observe(&hub, |_, _, cx| cx.notify())),
        hub,
    })
    .into()
}

/// What `identifiers` show, each from its decision.
fn read_previews(client: &Client, identifiers: &[String]) -> Vec<Answer<DecisionCard>> {
    let preview = |identifier: &String| {
        let item = client.decision(identifier)?.item;
        Ok(DecisionCard {
            identifier: item.identifier.unwrap_or_else(|| identifier.clone()),
            title: item.title,
            status: item.status,
            version: item.version,
        })
    };
    identifiers.iter().map(|it| Some(preview(it))).collect()
}

impl Render for Preview {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let state = self.hub.upgrade().and_then(|hub| {
            let support = &hub.read(cx).decision_support;
            support.client()?;
            support.cards.state(&self.identifier)
        });
        let content = match state {
            Some(cache::State::Loaded(loaded)) => card(loaded, &tokens, cx),
            Some(cache::State::Loading) => div().child(format!("Loading {}…", self.identifier)),
            _ => div().child("Decision unavailable"),
        };
        div()
            .id("irc-decision-hover-card")
            .role(gpui_kit::Role::Tooltip)
            .test_support()
            .font_family(cx.theme().font_family.clone())
            .m_3()
            .child(reference_card::frame(
                content,
                Treatment::Outline,
                &tokens,
                cx,
            ))
    }
}

fn card(detail: &DecisionCard, tokens: &Tokens, cx: &App) -> gpui_kit::Div {
    let (label, icon, tone) = status(detail.status);
    let identifier = detail.identifier.clone();
    v_flex()
        .w(rems(CARD_WIDTH_REM))
        .min_w_0()
        .gap_1()
        .child(
            h_flex()
                .justify_between()
                .gap_2()
                .child(
                    div()
                        .font_family(cx.theme().mono_font_family.clone())
                        .child(identifier.clone().test_text(identifier)),
                )
                .child(reference_card::pill(label, icon, tone, tokens)),
        )
        .child(
            div()
                .font_weight(gpui_kit::FontWeight::MEDIUM)
                .text_color(tokens.fg_strong)
                .whitespace_normal()
                .line_clamp(2)
                .child(detail.title.clone().test_text(detail.title.clone())),
        )
}

fn status(status: DecisionStatus) -> (&'static str, SvgIcon, Tone) {
    match status {
        DecisionStatus::Proposed => ("Proposed", IconName::CircleDot, Tone::Yellow),
        DecisionStatus::Accepted => ("Accepted", IconName::CircleCheck, Tone::Green),
        DecisionStatus::Rejected => ("Rejected", IconName::CircleX, Tone::Red),
        DecisionStatus::Superseded => ("Superseded", IconName::ArrowLeftRight, Tone::Muted),
        DecisionStatus::Withdrawn => ("Withdrawn", IconName::CircleDashed, Tone::Muted),
        _ => ("Unknown status", IconName::CircleDashed, Tone::Muted),
    }
}
