//! Default-on GitHub Actions dashboard. All service work runs off the UI thread.

mod agent_tools;
mod dashboard;
mod dialogs;
mod docks;
mod fetch;
mod filter_popup;
pub mod graph;
mod index;
mod initiative;
mod inspector;
mod keys;
mod lanes;
mod load;
mod menus;
mod model;
mod navigator;
mod notes;
mod open;
mod panel;
mod poll;
mod rows;
mod search_cache;
#[cfg(test)]
mod test_support;
mod toolbar;
mod view;
mod writes;

use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Instant;

use fetch::Fetch;
use gpui_kit::{Context, Entity, FocusHandle, Pixels, Task, WeakEntity};
use subspace_api_client::initiatives::repositories::Picker as InitiativePicker;
use subspace_framework::client_github::Client;
use subspace_framework::core::task_state::PollBackoff;
use subspace_framework::dashboard::list::{GroupNote, ListState, LoadStatus};
use subspace_framework::dashboard::menu::MenuAnchors;
use subspace_framework::dashboard::{DashboardEvent, ItemSearch, SearchDoc, Toast, Tokens, prefs};

use index::RecordIndex;
use model::{Filters, Record, Snapshot, View};

pub struct Actions {
    focus: FocusHandle,
    client: Option<Arc<Client>>,
    repos: Vec<String>,
    initiative: InitiativePicker,
    accounts: Vec<String>,
    login: Option<String>,
    preferred_account: Option<String>,
    generation: u64,
    search_pending: Option<search_cache::PendingHit>,
    data: HashMap<String, Snapshot>,
    list: ListState,
    /// The quiet line under each group with no rows, decided in `rebuild`.
    notes: HashMap<gpui_kit::SharedString, GroupNote>,
    search: Rc<ItemSearch>,
    view: View,
    filters: Filters,
    fetch: Fetch,
    visible: bool,
    error: Option<String>,
    loaded_at: Option<Instant>,
    last_full_load_started_at: Option<Instant>,
    queued_repos: BTreeSet<String>,
    poll: Option<Task<()>>,
    backoff: PollBackoff,
    /// Which docks show, saved as preferences.
    docks: docks::Docks,
    /// Where text starts in every panel, as of the last render. The shared
    /// list asks for its inset without the tokens to work it out.
    text_edge: Pixels,
    /// The tokens as of the last render, so that each row of the list reads
    /// them instead of working them out again.
    tokens: Tokens,
    /// Where each record of the current view is, rebuilt with the list.
    record_index: RecordIndex,
    /// Lets a control built outside `Context<Self>`, such as the detail
    /// panel's footer, reach the board.
    weak: WeakEntity<Actions>,
    filter_popup: Option<Entity<filter_popup::FilterPopup>>,
    graph: Entity<graph::FlowGraph>,
    /// The selected run's jobs, for the inspector and Flow.
    detail: panel::RunDetail,
    /// The item opened in a tab beside the view.
    open: Option<open::OpenTab>,
    /// The last token given to a jobs or log read; each read takes a new one.
    requests: u64,
    /// The jobs read in flight, by its token. One runs at a time; the
    /// selection or opened tab that waits is read when it ends.
    reading: Option<u64>,
    pending: Option<dialogs::Confirmation>,
    menu: Option<Entity<subspace_framework::dashboard::menu::Menu>>,
    menu_anchors: MenuAnchors,
    /// Follows the favourite repositories in the running config.
    _config: gpui_kit::Subscription,
    _sign_in: Option<gpui_kit::Subscription>,
    _prefs: gpui_kit::Subscription,
}

impl Actions {
    fn snapshot(&self) -> Option<&Snapshot> {
        self.data.get(&self.login.as_ref()?.to_lowercase())
    }

    fn records(&self) -> &[Record] {
        self.records_in(self.view)
    }

    /// The records `view` lists; Flow draws the runs.
    fn records_in(&self, view: View) -> &[Record] {
        let Some(data) = self.snapshot() else {
            return &[];
        };
        match view {
            View::Runs | View::Flow => &data.runs,
            View::Deployments => &data.deployments,
            View::Releases => &data.releases,
        }
    }

    /// The record of the current view with `key`.
    fn record(&self, key: &str) -> Option<&Record> {
        self.record_index.find(self.records(), key)
    }

    fn selected(&self) -> Option<&Record> {
        self.record(self.list.selected()?)
    }

    /// What the writes act on: the selection, unless the opened tab shows
    /// another item, when they act on nothing rather than on a run out of
    /// sight.
    fn write_target(&self) -> Option<&Record> {
        let selected = self.selected()?;
        match self.opened() {
            Some(open) if open.key != selected.key || open.view != self.view => None,
            _ => Some(selected),
        }
    }

    /// The current account's loaded runs, whatever the view.
    fn runs(&self) -> &[Record] {
        self.snapshot().map_or(&[][..], |data| data.runs.as_slice())
    }

    /// What the board knows about the account it reads as.
    fn account(&self) -> notes::Account<'_> {
        notes::Account::of(
            self.login.as_deref(),
            self.fetch.loads_records(),
            self.error.is_some(),
        )
    }

    fn rebuild(&mut self, cx: &mut Context<Self>) {
        let loading = self.fetch.loading_repos(&self.repos);
        let loaded = self
            .snapshot()
            .map(|data| data.loaded.clone())
            .unwrap_or_default();
        let progress = notes::Progress {
            loading: &loading,
            loaded: &loaded,
        };
        let groups = notes::visible_groups(
            rows::groups(self.records(), &self.repos, &self.filters, self.view),
            self.view,
            &self.filters,
            &progress,
            self.error.is_some(),
        );
        self.notes = notes::group_notes(&groups, self.view, &self.filters, &progress);
        let items = self
            .records()
            .iter()
            .map(|record| {
                (
                    SearchDoc::new(record.key.clone(), record.title.clone())
                        .meta(rows::search_meta(record)),
                    rows::row(record),
                )
            })
            .collect::<Vec<_>>();
        self.record_index = RecordIndex::new(self.records());
        self.list.set_groups(groups);
        self.list.set_status(self.load_status());
        self.search = Rc::new(ItemSearch::new(items));
        cx.notify();
    }

    fn load_status(&self) -> LoadStatus {
        if let Some(error) = &self.error {
            return LoadStatus::Failed {
                title: "Refresh failed; loaded records retained".into(),
                message: error.clone().into(),
            };
        }
        if !self.fetch.is_idle() && self.records().is_empty() {
            LoadStatus::Loading
        } else {
            LoadStatus::Ready
        }
    }

    fn close_filters(&mut self, cx: &mut Context<Self>) {
        self.filter_popup = None;
        cx.notify();
    }

    fn set_view(&mut self, view: View, cx: &mut Context<Self>) {
        self.filter_popup = None;
        self.search_pending = None;
        self.view = view;
        // Choosing a view shows it; an opened item keeps its tab.
        if let Some(open) = &mut self.open {
            open.active = false;
        }
        prefs::set(cx, "actions.view", view.title());
        self.rebuild(cx);
    }

    /// The shell's status line: the account and the counts that the heading
    /// and its context line once showed above the list.
    fn status_text(&self) -> String {
        let runs = self.runs();
        notes::status_line(&notes::Status {
            account: self.account(),
            runs: runs.len(),
            active: runs.iter().filter(|run| run.active).count(),
            filter: self.filters.status.title(),
            truncated: runs
                .iter()
                .any(|run| load::mapping::is_notice(run, load::mapping::RUNS_TRUNCATED)),
            freshness: notes::freshness(
                self.fetch.loads_records(),
                self.loaded_at.map(|at| at.elapsed().as_secs()),
            ),
        })
    }

    fn follow_account(&mut self, cx: &mut Context<Self>) {
        let preferred = load::saved_account(cx);
        if preferred != self.preferred_account {
            self.preferred_account = preferred;
            self.credentials_changed(cx);
        }
    }

    fn credentials_changed(&mut self, cx: &mut Context<Self>) {
        if self.pending.take().is_some_and(|pending| pending.busy) {
            cx.emit(DashboardEvent::Toast(Toast::info(
                "The GitHub account changed. Check GitHub for the previous request’s status.",
            )));
        }
        self.retire_account();
        self.login = None;
        self.data.clear();
        if self.visible {
            self.refresh_all(cx);
        } else {
            self.rebuild(cx);
        }
    }

    fn switch_account(&mut self, login: String, cx: &mut Context<Self>) {
        if self.pending.is_some() {
            return;
        }
        self.retire_account();
        search_cache::select_account(Some(login.clone()), &self.repos);
        self.login = Some(login.clone());
        self.preferred_account = Some(login.clone());
        prefs::set(cx, "actions.account", login);
        self.graph = panel::new_graph(cx);
        self.rebuild(cx);
        self.load_all(cx);
    }
    fn retire_account(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.search_pending = None;
        self.fetch = Fetch::Idle;
        self.loaded_at = None;
        self.last_full_load_started_at = None;
        self.queued_repos.clear();
        self.detail = Default::default();
        self.open = None;
        // The old account's read still ends, but its answer is dropped.
        self.reading = None;
    }
}
