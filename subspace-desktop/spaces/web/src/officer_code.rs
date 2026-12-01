//! The Space's selected officer, scoped to the current initiative's fleet.

use std::collections::BTreeMap;

use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::{
    AnyElement, Context, DismissEvent, IntoElement as _, Subscription, WeakEntity, Window,
};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::workspace::Toolbar;
use subspace_framework::dashboard::{PaletteCommand, anchored};
use subspace_framework::lucide::IconName;

use crate::{NativeSession, WebBoard, fleet_sites};

#[derive(Default)]
pub(crate) struct Officers {
    fleet: Option<String>,
    remembered: BTreeMap<String, String>,
}

pub(crate) struct OpenMenu {
    menu: WeakEntity<PopupMenu>,
    _dismissed: Subscription,
}

impl Officers {
    pub(crate) fn follow(&mut self, fleet: Option<&str>) -> Option<(String, String)> {
        self.fleet = fleet.map(str::to_owned);
        let fleet = self.fleet.as_deref()?;
        let (_, officer) = current(fleet_sites::officers(fleet)?, self.remembered.get(fleet))?;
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
}

impl OpenMenu {
    pub(crate) fn dismiss(self, cx: &mut Context<WebBoard>) {
        let _ = self.menu.update(cx, |_, cx| cx.emit(DismissEvent));
    }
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
        picker(board, cx)
            .into_iter()
            .fold(Toolbar::new("officer-code-toolbar"), Toolbar::leading)
    })
}

fn picker(board: &WebBoard, cx: &mut Context<WebBoard>) -> Option<AnyElement> {
    let fleet = board.officers.fleet.as_ref()?.clone();
    let roster = fleet_sites::officers(&fleet)?;
    let (active, officer) = current(roster, board.officers.remembered.get(&fleet))?;
    let active = active.clone();
    let owner = cx.weak_entity();
    let button = action_button(
        "officer-code-officer",
        Intent::Neutral,
        Some(IconName::Ship),
        officer.name.clone(),
    )
    .accessibility_label(format!("Officer: {}", officer.name))
    .dropdown_caret(true);
    Some(
        anchored::dropdown_menu(button, move |menu, window, cx| {
            cover_menu(&owner, window, cx);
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
    roster
        .iter()
        .map(|(id, officer)| {
            let (owner, fleet, id) = (owner.clone(), fleet.clone(), id.clone());
            PaletteCommand::callback(
                format!("Open OfficerCode for {}", officer.name),
                move |window, cx| {
                    let _ = owner.update(cx, |board, cx| {
                        board.select_officer(&fleet, &id, window, cx)
                    });
                },
            )
        })
        .collect()
}

fn cover_menu(board: &WeakEntity<WebBoard>, window: &mut Window, cx: &mut Context<PopupMenu>) {
    let menu = cx.weak_entity();
    let board = board.clone();
    window.defer(cx, move |_, cx| {
        let Some(menu) = menu.upgrade() else { return };
        let _ = board.update(cx, |board, cx| {
            board.officer_menu = Some(OpenMenu {
                menu: menu.downgrade(),
                _dismissed: cx.subscribe(&menu, |board, _, _: &DismissEvent, cx| {
                    board.officer_menu = None;
                    board.sync_shown(cx);
                }),
            });
            board.sync_shown(cx);
        });
    });
}

impl WebBoard {
    fn select_officer(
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
