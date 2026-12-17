//! OpenCode's fleet and ship selection.

use std::collections::BTreeMap;

use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::{AnyElement, Context, IntoElement as _, SharedString, Window};
use subspace_framework::dashboard::action::{Intent, action_button, menu_button};
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::dashboard::workspace::Toolbar;
use subspace_framework::dashboard::{PaletteCommand, anchored};
use url::Url;

use crate::{NativeSession, WebBoard, fleet_picker, fleet_sites, fleet_words};

#[derive(Default)]
pub(crate) struct Officers {
    fleets: Vec<FleetChoice>,
    fleet: Option<String>,
    remembered: BTreeMap<String, String>,
}

#[derive(Clone)]
struct FleetChoice {
    id: &'static str,
    label: SharedString,
}

impl Officers {
    pub(crate) fn configured() -> Self {
        let mut fleets = fleet_sites::officer_fleets()
            .filter_map(|(fleet, officer_id, officer)| fleet_choice(fleet, officer_id, officer))
            .collect::<Vec<_>>();
        fleets.sort_by(|a, b| a.label.cmp(&b.label));
        Self {
            fleets,
            ..Self::default()
        }
    }

    pub(crate) fn initial(&mut self) -> Option<(String, String)> {
        let first = self.fleets.first()?.id;
        self.select_fleet(first)
    }

    fn select_fleet(&mut self, fleet: &str) -> Option<(String, String)> {
        let (_, officer) = current(fleet_sites::officers(fleet)?, self.remembered.get(fleet))?;
        self.fleet = Some(fleet.to_owned());
        Some((fleet.to_owned(), officer.url.clone()))
    }

    fn select(&mut self, fleet: &str, id: &str) -> Option<(String, String)> {
        if self.fleet.as_deref() != Some(fleet) {
            return None;
        }
        let officer = fleet_sites::officers(fleet)?.get(id)?;
        self.remembered.insert(fleet.to_owned(), id.to_owned());
        Some((fleet.to_owned(), officer.url.clone()))
    }

    fn ship_origin(&self) -> Option<&str> {
        let fleet = self.fleet.as_ref()?;
        let (_, officer) = current(fleet_sites::officers(fleet)?, self.remembered.get(fleet))?;
        Some(&officer.url)
    }
}

fn fleet_choice(
    fleet: &'static str,
    officer_id: &str,
    officer: &fleet_sites::Officer,
) -> Option<FleetChoice> {
    let url = Url::parse(&officer.url).ok()?;
    let host = url.host_str()?;
    // Installer routes use <officer>.<fleet domain>; profile keys are UUIDs.
    let label = host
        .strip_prefix(officer_id)
        .and_then(|suffix| suffix.strip_prefix('.'))
        .unwrap_or(host);
    Some(FleetChoice {
        id: fleet,
        label: label.to_owned().into(),
    })
}

fn current<'a>(
    roster: &'a BTreeMap<String, fleet_sites::Officer>,
    remembered: Option<&String>,
) -> Option<(&'a String, &'a fleet_sites::Officer)> {
    remembered
        .and_then(|id| roster.get_key_value(id))
        .or_else(|| roster.first_key_value())
}

pub(crate) fn toolbar(board: &WebBoard, cx: &mut Context<WebBoard>) -> Option<Toolbar> {
    (board.fleet_site == Some(fleet_sites::Service::OfficerCode)).then(|| {
        fleet_menu(board, cx)
            .into_iter()
            .chain(picker(board, cx))
            .chain(crate::officer_pairing::crew(
                board,
                board.officers.ship_origin(),
                cx,
            ))
            .chain(crate::officer_pairing::shortcut(board, cx))
            .chain(crate::officer_pairing::control(board, cx))
            .fold(Toolbar::new("officer-code-toolbar"), Toolbar::leading)
    })
}

fn fleet_menu(board: &WebBoard, cx: &mut Context<WebBoard>) -> Option<AnyElement> {
    let [_, _, ..] = board.officers.fleets.as_slice() else {
        return None;
    };
    let selected = board.officers.fleet.as_deref()?;
    let choice = board
        .officers
        .fleets
        .iter()
        .find(|choice| choice.id == selected)?;
    let active = choice.id;
    let universe = FleetUniverse::current(cx);
    let button = menu_button(
        "officer-code-fleet",
        universe.fleet_glyph(),
        fleet_words::fleet_named(universe, &choice.label),
        false,
    );
    let owner = cx.weak_entity();
    let choices = board.officers.fleets.clone();
    Some(
        anchored::dropdown_menu(button, move |menu, window, cx| {
            fleet_picker::cover(&owner, WebBoard::set_native_menu, window, cx);
            choices
                .iter()
                .fold(menu, |menu, FleetChoice { id, label }| {
                    let (owner, id) = (owner.clone(), *id);
                    menu.item(
                        PopupMenuItem::new(label.clone())
                            .checked(id == active)
                            .on_click(move |_, window, cx| {
                                let _ = owner.update(cx, |board, cx| {
                                    board.select_officer_fleet(id, window, cx);
                                });
                            }),
                    )
                })
        })
        .into_any_element(),
    )
}

fn picker(board: &WebBoard, cx: &mut Context<WebBoard>) -> Option<AnyElement> {
    let fleet = board.officers.fleet.as_ref()?.clone();
    let roster = fleet_sites::officers(&fleet)?;
    let (active, officer) = current(roster, board.officers.remembered.get(&fleet))?;
    let active = active.clone();
    let owner = cx.weak_entity();
    let universe = FleetUniverse::current(cx);
    let label = fleet_words::ship_named(universe, &officer.name);
    let button = action_button(
        "officer-code-officer",
        Intent::Neutral,
        Some(universe.ship_glyph()),
        label.clone(),
    )
    .accessibility_label(label)
    .dropdown_caret(true);
    Some(
        anchored::dropdown_menu(button, move |menu, window, cx| {
            fleet_picker::cover(&owner, WebBoard::set_native_menu, window, cx);
            roster.iter().fold(menu, |menu, (id, officer)| {
                let (owner, fleet, id) = (owner.clone(), fleet.clone(), id.clone());
                menu.item(
                    PopupMenuItem::new(officer.name.clone())
                        .checked(id == active)
                        .on_click(move |_, window, cx| {
                            let _ = owner.update(cx, |board, cx| {
                                board.select_officer(&fleet, &id, window, cx)
                            });
                        }),
                )
            })
        })
        .into_any_element(),
    )
}

pub(crate) fn commands(board: &WebBoard, cx: &Context<WebBoard>) -> Vec<PaletteCommand> {
    let Some(fleet) = board.officers.fleet.as_ref() else {
        return Vec::new();
    };
    let Some(roster) = fleet_sites::officers(fleet) else {
        return Vec::new();
    };
    let owner = cx.weak_entity();
    let universe = FleetUniverse::current(cx);
    let fleets = board
        .officers
        .fleets
        .iter()
        .filter(|choice| choice.id != fleet)
        .map(|FleetChoice { id, label }| {
            let (owner, id) = (owner.clone(), *id);
            PaletteCommand::callback(
                fleet_words::switch_to(universe, Some("OpenCode"), label),
                move |window, cx| {
                    let _ = owner.update(cx, |board, cx| {
                        board.select_officer_fleet(id, window, cx);
                    });
                },
            )
        });
    let officers = roster.iter().map(|(id, officer)| {
        let (owner, fleet, id) = (owner.clone(), fleet.clone(), id.clone());
        PaletteCommand::callback(
            format!("Open {} in OpenCode", officer.name),
            move |window, cx| {
                let _ = owner.update(cx, |board, cx| {
                    board.select_officer(&fleet, &id, window, cx)
                });
            },
        )
    });
    fleets.chain(officers).collect()
}

impl WebBoard {
    fn select_officer_fleet(&mut self, fleet: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(selected) = self.officers.select_fleet(fleet) else {
            return;
        };
        self.select_fleet_site(
            fleet_sites::Service::OfficerCode,
            Some(selected),
            window,
            cx,
        );
    }

    pub(crate) fn select_officer(
        &mut self,
        fleet: &str,
        id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(selected) = self.officers.select(fleet, id) else {
            return;
        };
        self.select_fleet_site(
            fleet_sites::Service::OfficerCode,
            Some(selected),
            window,
            cx,
        );
    }
}

pub(crate) type ManagedSession = fn(&str, &str) -> Option<NativeSession>;

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::{current, fleet_sites::Officer};

    #[test]
    fn a_remembered_officer_is_used_only_when_present_in_the_active_roster() {
        let roster = BTreeMap::from([
            (
                "atlas".to_owned(),
                Officer {
                    name: "Atlas".into(),
                    url: "https://atlas.code.example.com".into(),
                },
            ),
            (
                "cygnus".to_owned(),
                Officer {
                    name: "Cygnus".into(),
                    url: "https://cygnus.code.example.com".into(),
                },
            ),
        ]);
        assert_eq!(
            current(&roster, Some(&"cygnus".into())).map(|(id, _)| id.as_str()),
            Some("cygnus")
        );
        assert_eq!(
            current(&roster, Some(&"other".into())).map(|(id, _)| id.as_str()),
            Some("atlas")
        );
    }
}
