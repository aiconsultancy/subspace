//! Page prior revisions without replacing the current briefing.
use super::{ChannelStatus, Panel, Route, Scope, Tab, detail};
use crate::conversation::Conversation;
use crate::hub::briefings::history_page;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{AppContext as _, Context, Div, ParentElement as _, Styled as _};
use subspace_api_client::Client;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::lucide::IconName;
impl Conversation {
    pub(crate) fn sync_history(&mut self, cx: &mut Context<Self>) {
        if self.brief.tab != Tab::History {
            return;
        }
        let hub = self.hub.read(cx);
        let Some((route, status)) = hub.briefing(&self.buffer, cx) else {
            self.brief = Panel::default();
            return;
        };
        if let Some((scope, key, page)) = &self.brief.page
            && (Scope::read(hub, cx).is_none_or(|now| !now.same_reader_and_fleets(scope))
                || *key != route
                || page.current != status.current)
        {
            self.history(None, cx);
        }
    }

    pub(super) fn history(&mut self, before: Option<u64>, cx: &mut Context<Self>) {
        let hub = self.hub.read(cx);
        let Some((route, _)) = hub.briefing(&self.buffer, cx) else {
            return;
        };
        let Some(scope) = Scope::read(hub, cx) else {
            return;
        };
        self.brief.tab = Tab::History;
        let earlier = self.brief.page.take().filter(|(who, key, page)| {
            before.is_some()
                && who.same_reader_and_fleets(&scope)
                && key == &route
                && page.next_before == before
        });
        self.brief.task = Some(cx.spawn(async move |this, cx| {
            let query = route.clone();
            let response = cx
                .background_spawn(async move {
                    let client = Client::new().ok()?;
                    let result = client.channel_status(&query.fleet, query.ship.as_deref(), before);
                    if client.account_changed() {
                        return None;
                    }
                    history_page(result, earlier.map(|(_, _, page)| page))
                })
                .await;
            _ = this.update(cx, |this, cx| {
                this.brief.task = None;
                if let Some(data) = response {
                    this.install_history(scope, route, data, cx);
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    // A catalogue refresh can advance its revision while this page is in flight.
    // Recheck the reader, route and current briefing before showing any history.
    fn install_history(
        &mut self,
        scope: Scope,
        route: Route,
        data: ChannelStatus,
        cx: &Context<Self>,
    ) {
        let hub = self.hub.read(cx);
        if let Some(now) = Scope::read(hub, cx)
            && now.same_reader_and_fleets(&scope)
            && let Some((key, status)) = hub.briefing(&self.buffer, cx)
            && key == route
            && data.current == status.current
        {
            self.brief.page = Some((now, route, data));
        }
    }

    pub(super) fn revisions(&self, key: &Route, cx: &mut Context<Self>) -> Div {
        let mut body = v_flex().gap_4();
        if self.brief.task.is_some() {
            return body.child("Loading status history…");
        }
        let scope = Scope::read(self.hub.read(cx), cx);
        let page = self.brief.page.as_ref().filter(|(who, k, _)| {
            scope
                .as_ref()
                .is_some_and(|now| now.same_reader_and_fleets(who))
                && k == key
        });
        let Some((_, _, page)) = page else {
            return body
                .child("History unavailable.")
                .child(page_button(None, cx));
        };
        if page.history.is_empty() {
            body = body.child("No earlier status available.");
        }
        let universe = FleetUniverse::current(cx);
        for item in &page.history {
            body = body.child(detail(item, key, universe, &self.row_context(cx), cx));
        }
        if let Some(next) = page.next_before {
            body = body.child(page_button(Some(next), cx));
        }
        body
    }
}

fn page_button(before: Option<u64>, cx: &Context<Conversation>) -> Div {
    let label = if before.is_some() {
        "Older revisions"
    } else {
        "Reload history"
    };
    h_flex().child(
        action_button(
            "brief-history-page",
            Intent::Quiet,
            Some(IconName::Clock),
            label,
        )
        .on_click(cx.listener(move |this, _, _, cx| this.history(before, cx))),
    )
}
