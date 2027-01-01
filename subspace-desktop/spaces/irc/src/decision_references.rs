//! Decision chips open the workspace's decision page. The passive hover
//! card uses an account-scoped cache of visible decisions.

use std::time::{Duration, Instant};

use gpui_kit::base::TestTextExt as _;
use gpui_kit::component::{ActiveTheme as _, h_flex, v_flex};
use gpui_kit::{
    AnyView, App, AppContext as _, Context, InteractiveElement as _, IntoElement,
    ParentElement as _, Render, StatefulInteractiveElement as _, Styled as _, Subscription, Task,
    TestSupportExt as _, WeakEntity, Window, div, rems,
};
use subspace_api_client::model::DecisionStatus;
use subspace_api_client::reference_cards::DecisionCard;
use subspace_api_client::{Client, Error};
use subspace_client_irc::BufferKey;
use subspace_framework::contracts::decisions::{self, OpenDecision};
use subspace_framework::dashboard::contracts::{self, MessageKey};
use subspace_framework::dashboard::reference_card::{self, Treatment};
use subspace_framework::dashboard::{BoardNavigation, DashboardEvent, Tokens, Tone};
use subspace_framework::lucide::{IconName, SvgIcon};

use crate::{ID, Irc, back, hub::Hub};

const CAPABILITY_RETRY: Duration = Duration::from_secs(60);
const CARD_WIDTH_REM: f32 = 320. / subspace_framework::dashboard::density::REFERENCE_REM;

mod cache;
pub(crate) use cache::want;

/// One observation belongs to the account and origin that read it.
struct Observation {
    client: Option<Client>,
    /// None while the API is not known to support decision references.
    reader: Option<Reader>,
    checked: Instant,
}

/// What the API said of itself and the signed-in account.
#[derive(Clone, Copy)]
pub(crate) struct Reader {
    /// A person can answer a question; an agent cannot.
    pub human: bool,
    /// Whether it answers references with cards.
    pub cards: bool,
}

impl Reader {
    fn read(client: &Client) -> Option<Self> {
        let supported = client.supports_decision_identifiers() == Ok(true);
        let me = supported.then(|| client.me().ok()).flatten()?;
        Some(Self {
            human: me.kind == "human",
            cards: client.serves_reference_cards(&me),
        })
    }
}

#[derive(Default)]
pub(crate) struct Support {
    observed: Option<Observation>,
    read: Option<Task<()>>,
    cards: cache::Cards,
}

impl Support {
    pub(crate) fn client(&self) -> Option<&Client> {
        self.reader().map(|(client, _)| client)
    }

    pub(crate) fn reader(&self) -> Option<(&Client, Reader)> {
        let observed = self.observed.as_ref()?;
        let client = observed.client.as_ref()?;
        (!client.account_changed()).then_some((client, observed.reader?))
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
            self.cards = cache::Cards::default();
            cx.notify();
        }
        if self.read.is_some() || self.not_due() {
            return;
        }
        let read = cx.background_spawn(async move {
            let client = connect().ok();
            Observation {
                reader: client.as_ref().and_then(Reader::read),
                client,
                checked: Instant::now(),
            }
        });
        self.read = Some(cx.spawn(async move |hub, cx| {
            let observed = read.await;
            _ = hub.update(cx, |hub, cx| {
                hub.decision_support.read = None;
                hub.decision_support.observed = Some(observed);
                hub.decision_support.cards = cache::Cards::default();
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
                && (observed.reader.is_some() || observed.checked.elapsed() < CAPABILITY_RETRY)
        })
    }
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
            cache::read(hub, std::iter::once(identifier.clone()), 1, cx);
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

/// What each of `identifiers` shows: from a card when the API serves `cards`,
/// else from the decision.
fn read_previews(
    client: &Client,
    identifiers: &[String],
    cards: bool,
) -> Vec<Result<DecisionCard, Error>> {
    let cards = cards.then(|| client.decision_cards(identifiers));
    let mut cards = cards.into_iter().flatten();
    let preview = |identifier: &String| {
        let card = cards.next().flatten();
        card.unwrap_or_else(|| read_preview(client, identifier))
    };
    identifiers.iter().map(preview).collect()
}

fn read_preview(client: &Client, identifier: &str) -> Result<DecisionCard, Error> {
    let item = client.decision(identifier)?.item;
    Ok(DecisionCard {
        identifier: item.identifier.unwrap_or_else(|| identifier.to_owned()),
        title: item.title,
        status: item.status,
        version: item.version.unwrap_or_default(),
    })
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
