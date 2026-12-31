//! Initiative settings owned by the product, using the signed-in Subspace API.

mod edits;
mod view;
mod words;

use gpui_kit::component::input::InputState;
use gpui_kit::{
    AnyView, AnyWindowHandle, App, AppContext as _, Context, Entity, Subscription, Window,
};
use subspace_api_client::initiative_admin::{Fleet, Initiative, Repositories, SettingsError};
use subspace_api_client::{
    Client,
    initiatives::{Catalog, repositories},
    model::Me,
};
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::{lucide::IconName, shell::SettingsExtension};

const ID: &str = "initiatives";

pub(crate) const fn registration() -> SettingsExtension {
    SettingsExtension::new(ID, "Initiatives", IconName::Users, create)
        .in_product_group("Subspace", crate::subspace_settings_connected)
}

fn create(window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| Page::new(window, cx)).into()
}

struct Catalogue {
    me: Me,
    initiatives: Vec<Initiative>,
    fleets: Vec<Fleet>,
}

impl Catalogue {
    fn load(client: &Client) -> Result<Self, SettingsError> {
        let me = client.me_afresh()?;
        let initiatives = client.settings_initiatives()?;
        let fleets = client.settings_fleets()?;
        Ok(Self {
            me,
            initiatives,
            fleets,
        })
    }

    fn can_edit(&self) -> bool {
        self.me.kind == "human" && self.me.is_admin
    }

    fn fleet_names(&self, ids: &[String], universe: FleetUniverse) -> String {
        ids.iter()
            .map(|id| {
                self.fleets
                    .iter()
                    .find(|fleet| &fleet.id == id)
                    .map_or_else(|| words::unavailable(universe), |fleet| fleet.name.clone())
            })
            .collect::<Vec<_>>()
            .join(", ")
    }
}

struct Detail {
    initiative: Initiative,
    assigned: Vec<String>,
    repositories: Repositories,
}

impl Detail {
    fn new((initiative, repositories): (Initiative, Repositories)) -> Self {
        let assigned = initiative.assigned_fleets().to_vec();
        Self {
            initiative,
            assigned,
            repositories,
        }
    }

    fn fleets_changed(&self) -> bool {
        self.assigned != self.initiative.assigned_fleets()
    }
}

enum Screen {
    List,
    Create,
    Detail {
        id: String,
        data: Option<Box<Detail>>,
    },
}

struct Inputs {
    search: Entity<InputState>,
    name: Entity<InputState>,
    repository: Entity<InputState>,
    _changes: [Subscription; 3],
}

impl Inputs {
    fn new(window: &mut Window, cx: &mut Context<Page>) -> Self {
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search initiatives"));
        let name = cx.new(|cx| InputState::new(window, cx));
        let repository = cx.new(|cx| InputState::new(window, cx).placeholder("owner/repository"));
        let changes =
            [&search, &name, &repository].map(|input| cx.observe(input, |_, _, cx| cx.notify()));
        Self {
            search,
            name,
            repository,
            _changes: changes,
        }
    }
}

struct Page {
    window: AnyWindowHandle,
    client: Option<Client>,
    screen: Screen,
    catalogue: Option<Catalogue>,
    inputs: Inputs,
    busy: Option<&'static str>,
    error: Option<String>,
    confirmation: Option<&'static str>,
    reload_needed: bool,
    catalogue_stale: bool,
    started: bool,
}

impl Page {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        Self {
            window: window.window_handle(),
            client: None,
            screen: Screen::List,
            catalogue: None,
            inputs: Inputs::new(window, cx),
            busy: None,
            error: None,
            confirmation: None,
            reload_needed: false,
            catalogue_stale: false,
            started: false,
        }
    }

    fn load_catalogue(&mut self, cx: &mut Context<Self>) {
        if self.busy.is_some() {
            return;
        }
        self.screen = Screen::List;
        self.catalogue = None;
        self.catalogue_stale = false;
        self.client = None;
        self.reset_feedback();
        let client = match Client::new() {
            Ok(client) => client,
            Err(error) => {
                self.error = Some(error.to_string());
                cx.notify();
                return;
            }
        };
        self.client = Some(client);
        self.run(
            "Loading initiatives…",
            Catalogue::load,
            |_, cx| refresh_after_reload(None, cx),
            |page, catalogue, _| page.catalogue = Some(catalogue),
            cx,
        );
    }

    fn open(&mut self, id: String, cx: &mut Context<Self>) {
        self.load_detail(id, false, cx);
    }

    fn load_detail(&mut self, id: String, refresh_spaces: bool, cx: &mut Context<Self>) {
        if self.busy.is_some() || !self.connected(cx) {
            return;
        }
        self.screen = Screen::Detail {
            id: id.clone(),
            data: None,
        };
        self.run(
            "Loading initiative…",
            move |client| {
                let detail = client.initiative_settings(&id)?;
                let fleets = refresh_spaces
                    .then(|| client.settings_fleets())
                    .transpose()?;
                Ok((detail, fleets))
            },
            move |((initiative, _), _), cx| {
                if refresh_spaces {
                    refresh_after_reload(Some(&initiative.id), cx);
                }
            },
            move |page, (result, fleets), _| {
                if let Some(fleets) = fleets
                    && let Some(catalogue) = &mut page.catalogue
                {
                    catalogue.fleets = fleets;
                }
                page.catalogue_stale |= refresh_spaces;
                page.remember(&result.0);
                if let Screen::Detail { data, .. } = &mut page.screen {
                    *data = Some(Box::new(Detail::new(result)));
                }
            },
            cx,
        );
    }

    fn remember(&mut self, initiative: &Initiative) {
        if let Some(record) = self.catalogue.as_mut().and_then(|catalogue| {
            catalogue
                .initiatives
                .iter_mut()
                .find(|row| row.id == initiative.id)
        }) {
            *record = initiative.clone();
        }
    }

    fn detail(&self) -> Option<&Detail> {
        match &self.screen {
            Screen::Detail { data, .. } => data.as_deref(),
            _ => None,
        }
    }

    fn detail_mut(&mut self) -> Option<&mut Detail> {
        match &mut self.screen {
            Screen::Detail { data, .. } => data.as_deref_mut(),
            _ => None,
        }
    }

    fn reset_feedback(&mut self) {
        self.error = None;
        self.confirmation = None;
        self.reload_needed = false;
    }

    fn connected(&self, cx: &App) -> bool {
        self.client
            .as_ref()
            .is_none_or(|client| client.account_ready(cx))
    }

    fn run<T: Send + 'static>(
        &mut self,
        label: &'static str,
        request: impl FnOnce(&Client) -> Result<T, SettingsError> + Send + 'static,
        refresh: impl FnOnce(&T, &mut App) + 'static,
        apply: impl FnOnce(&mut Self, T, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.client.clone() else {
            return;
        };
        self.reset_feedback();
        self.busy = Some(label);
        let work = cx.background_spawn(async move { (request(&client), client) });
        cx.spawn(async move |entity, cx| {
            let (result, client) = work.await;
            if let Ok(saved) = &result {
                // A write can finish after Settings closes. The Spaces still need its result.
                cx.update(|cx| {
                    if client.account_ready(cx) {
                        refresh(saved, cx);
                    }
                });
            }
            _ = entity.update(cx, |page, cx| {
                page.busy = None;
                if client.account_ready(cx) {
                    page.apply(result, apply, cx);
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn apply<T>(
        &mut self,
        result: Result<T, SettingsError>,
        accept: impl FnOnce(&mut Self, T, &mut Context<Self>),
        cx: &mut Context<Self>,
    ) {
        match result {
            Ok(result) => accept(self, result, cx),
            Err(error) => {
                self.reload_needed =
                    matches!(error, SettingsError::Conflict | SettingsError::Unconfirmed);
                self.error = Some(error.to_string());
            }
        }
    }
}

fn refresh_assignments(cx: &mut App) {
    Catalog::shared(cx).update(cx, Catalog::refresh_after_edit);
}

fn refresh_after_reload(initiative: Option<&str>, cx: &mut App) {
    let catalogue = Catalog::shared(cx);
    let initiative = initiative.map(str::to_owned).or_else(|| {
        catalogue
            .read(cx)
            .selected()
            .map(|selected| selected.id.clone())
    });
    catalogue.update(cx, Catalog::refresh_after_edit);
    if let Some(initiative) = initiative {
        repositories::refresh_after_edit(&initiative, cx);
    }
}
