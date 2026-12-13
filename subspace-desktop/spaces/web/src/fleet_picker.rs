//! Native fleet selection for AgentsView and CLIProxyAPI.

use std::collections::BTreeMap;

use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::{
    AnyElement, App, BorrowAppContext as _, Context, DismissEvent, Entity, Global,
    IntoElement as _, Subscription, WeakEntity, Window,
};
use subspace_api_client::{initiatives::Catalog, signed_in_generation};
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::dashboard::{
    PaletteCommand,
    action::menu_button,
    anchored,
    toolbar_label::{self, ToolbarLabel},
};

use crate::fleet_sites::{FleetSite, Service};

pub(crate) struct Picks {
    catalogue: Entity<Catalog>,
    choices: BTreeMap<Service, Pick>,
}

impl Global for Picks {}

struct Pick {
    context: Initiative,
    fleet: String,
}

#[derive(Clone, PartialEq, Eq)]
struct Initiative {
    account: Option<u64>,
    actor: String,
    id: String,
}

impl Initiative {
    fn current(catalogue: &Catalog) -> Option<Self> {
        Some(Self {
            account: signed_in_generation(),
            actor: catalogue.actor()?.to_owned(),
            id: catalogue.selected()?.id.clone(),
        })
    }
}

impl Picks {
    pub(crate) fn install(cx: &mut App) {
        if cx.try_global::<Self>().is_none() {
            let catalogue = Catalog::shared(cx);
            cx.set_global(Self {
                catalogue,
                choices: BTreeMap::new(),
            });
        }
    }

    fn preferred<'a>(service: Service, catalogue: &Catalog, cx: &'a App) -> Option<&'a str> {
        let pick = cx.try_global::<Self>()?.choices.get(&service)?;
        (pick.context == Initiative::current(catalogue)?).then_some(&pick.fleet)
    }

    pub(crate) fn selected(service: Service, catalogue: &Catalog, cx: &App) -> Option<FleetSite> {
        let mut choices = service.operator_choices(catalogue);
        let index = selected_index(
            &choices,
            Self::preferred(service, catalogue, cx),
            catalogue.selected()?.fleet_id.as_deref(),
        )?;
        Some(choices.remove(index))
    }
}

fn catalogue(cx: &App) -> Option<&Catalog> {
    Some(cx.try_global::<Picks>()?.catalogue.read(cx))
}

fn selected_index(
    choices: &[FleetSite],
    preferred: Option<&str>,
    primary: Option<&str>,
) -> Option<usize> {
    [preferred, primary]
        .into_iter()
        .flatten()
        .find_map(|id| choices.iter().position(|fleet| fleet.id == id))
        .or_else(|| (!choices.is_empty()).then_some(0))
}

pub(crate) struct OpenMenu {
    menu: WeakEntity<PopupMenu>,
    _dismissed: Subscription,
}

impl OpenMenu {
    pub(crate) fn dismiss(self, cx: &mut App) {
        let _ = self.menu.update(cx, |_, cx| cx.emit(DismissEvent));
    }
}

type SetMenu<Board> = fn(&mut Board, Option<OpenMenu>, &mut Context<Board>);

pub(crate) fn button<Board: 'static>(
    service: Service,
    set_menu: SetMenu<Board>,
    cx: &mut Context<Board>,
) -> Option<AnyElement> {
    let catalogue = catalogue(cx)?;
    let context = Initiative::current(catalogue)?;
    let choices = service.operator_choices(catalogue);
    let active = selected_index(
        &choices,
        Picks::preferred(service, catalogue, cx),
        catalogue.selected()?.fleet_id.as_deref(),
    )?;
    let fleet = &choices[active];
    let universe = FleetUniverse::current(cx);
    let label = crate::fleet_words::fleet_named(universe, &fleet.name);
    if choices.len() == 1 {
        let label = ToolbarLabel {
            icon: Some(universe.fleet_glyph().into()),
            accessible: label.into(),
            text: fleet.name.clone().into(),
        };
        return Some(toolbar_label::label("operator-fleet", label, cx).into_any_element());
    }
    let button = menu_button("operator-fleet", universe.fleet_glyph(), label, false);
    let owner = cx.weak_entity();
    Some(
        anchored::dropdown_menu(button, move |menu, window, cx| {
            cover(&owner, set_menu, window, cx);
            choices
                .iter()
                .enumerate()
                .fold(menu, |menu, (index, fleet)| {
                    let fleet_id = fleet.id.clone();
                    let context = context.clone();
                    menu.item(
                        PopupMenuItem::new(fleet.name.clone())
                            .checked(index == active)
                            .on_click(move |_, _, cx| pick(service, &context, &fleet_id, cx)),
                    )
                })
        })
        .into_any_element(),
    )
}

pub(crate) fn commands(service: Service, cx: &App) -> Vec<PaletteCommand> {
    let Some(catalogue) = catalogue(cx) else {
        return Vec::new();
    };
    let Some(context) = Initiative::current(catalogue) else {
        return Vec::new();
    };
    let Some(selected) = Picks::selected(service, catalogue, cx) else {
        return Vec::new();
    };
    let universe = FleetUniverse::current(cx);
    service
        .operator_choices(catalogue)
        .into_iter()
        .filter(|fleet| fleet.id != selected.id)
        .map(|fleet| {
            let context = context.clone();
            let label = crate::fleet_words::switch_to(universe, None, &fleet.name);
            PaletteCommand::callback(label, move |_, cx| {
                pick(service, &context, &fleet.id, cx);
            })
        })
        .collect()
}

fn pick(service: Service, context: &Initiative, fleet: &str, cx: &mut App) {
    let Some(catalogue) = catalogue(cx) else {
        return;
    };
    if Initiative::current(catalogue).as_ref() != Some(context)
        || !service
            .operator_choices(catalogue)
            .iter()
            .any(|choice| choice.id == fleet)
    {
        return;
    }
    cx.update_global::<Picks, _>(|picks, _| {
        picks.choices.insert(
            service,
            Pick {
                context: context.clone(),
                fleet: fleet.to_owned(),
            },
        );
    });
}

pub(crate) fn cover<Board: 'static>(
    board: &WeakEntity<Board>,
    set_menu: SetMenu<Board>,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) {
    let menu = cx.weak_entity();
    let board = board.clone();
    window.defer(cx, move |_, cx| {
        let Some(menu) = menu.upgrade() else { return };
        let _ = board.update(cx, |board, cx| {
            let dismissed = cx.subscribe(&menu, move |board, _, _: &DismissEvent, cx| {
                set_menu(board, None, cx);
            });
            set_menu(
                board,
                Some(OpenMenu {
                    menu: menu.downgrade(),
                    _dismissed: dismissed,
                }),
                cx,
            );
        });
    });
}

#[cfg(test)]
mod tests {
    use super::{FleetSite, selected_index};

    #[test]
    fn an_explicit_fleet_wins_and_an_unassigned_choice_falls_back_to_the_primary() {
        let names = ["alternate", "primary"];
        let choices = names.map(|name| FleetSite {
            id: name.into(),
            name: name.into(),
            address: format!("https://{name}.example.com/"),
        });
        assert_eq!(
            selected_index(&choices, Some("alternate"), Some("primary")),
            Some(0)
        );
        assert_eq!(
            selected_index(&choices, Some("removed"), Some("primary")),
            Some(1)
        );
        assert_eq!(selected_index(&choices, None, Some("missing")), Some(0));
    }
}
