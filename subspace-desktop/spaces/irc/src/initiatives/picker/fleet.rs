//! Fleet choices drawn from all the person's initiative assignments.

use std::collections::BTreeMap;

use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::{AnyElement, App, Context, IntoElement as _, div};
use subspace_api_client::{
    initiatives::Catalog,
    model::{Fleet, MemberInitiative},
};
use subspace_framework::{
    dashboard::{
        action::menu_button,
        menu::{MenuContents, MenuOption},
        overflow_toolbar::{OverflowUnit, PopupEntry},
    },
    lucide::IconName,
};

use super::{FLEET, catalog, open};
use crate::Irc;

pub(super) fn pick_fleet(board: &mut Irc, id: &str, cx: &mut Context<Irc>) {
    let Some(hub) = board.hub.clone() else {
        return;
    };
    let accepted = hub.update(cx, |hub, cx| {
        let accepted = hub.initiatives.select_fleet(id, cx);
        if accepted {
            hub.initiatives.remember_fleet(cx);
            cx.notify();
        }
        accepted
    });
    if !accepted {
        return;
    }
    let group = board.networks.iter().find_map(|network| {
        let key = crate::rows::fleet_group_key(&network.id, id);
        board.group_networks.contains_key(&key).then_some(key)
    });
    if let Some(key) = group {
        board.list.select(key);
    }
}

fn fleets(catalog: &Catalog) -> Vec<&Fleet> {
    let unique: BTreeMap<_, _> = catalog
        .memberships()
        .iter()
        .flat_map(MemberInitiative::assigned_fleets)
        .map(|fleet| (fleet.id.as_str(), fleet))
        .collect();
    let mut fleets: Vec<_> = unique.into_values().collect();
    fleets.sort_by(|a, b| (&a.name, &a.id).cmp(&(&b.name, &b.id)));
    fleets
}

pub(super) fn fleet_menu(board: &Irc, catalog: &Catalog, cx: &App) -> Option<MenuContents> {
    let choices = fleets(catalog);
    if choices.len() < 2 {
        return None;
    }
    let selected = board.hub.as_ref()?.read(cx).initiatives.selected_fleet();
    let options: Vec<_> = choices
        .into_iter()
        .map(|fleet| {
            MenuOption::new(fleet.id.clone(), fleet.name.clone())
                .checked(selected == Some(fleet.id.as_str()))
        })
        .collect();
    Some(MenuContents::new("Fleet", "Filter fleets", options))
}

pub(super) fn fleet_name<'a>(board: &'a Irc, cx: &'a App) -> Option<&'a str> {
    let catalog = catalog(board, cx)?;
    let selected = board.hub.as_ref()?.read(cx).initiatives.selected_fleet();
    let fleets = fleets(catalog);
    if fleets.len() < 2 {
        return None;
    }
    let fleet = fleets
        .iter()
        .find(|fleet| selected == Some(fleet.id.as_str()));
    fleet
        .map(|fleet| fleet.name.as_str())
        .or(Some("Choose fleet"))
}

pub(super) fn fleet_button(
    board: &Irc,
    navigator: bool,
    cx: &mut Context<Irc>,
) -> Option<AnyElement> {
    let name = fleet_name(board, cx)?.to_owned();
    let label = format!("Fleet: {name}");
    let text = if navigator { name } else { label.clone() };
    let button = menu_button("irc-fleet-button", IconName::Ship, text, false)
        .accessibility_label(label)
        .on_click(cx.listener(|board, _, window, cx| open(board, FLEET, window, cx)));
    Some(board.initiative_menu.anchors.trigger(FLEET, button, cx))
}

pub(super) fn fleet_unit(board: &Irc, cx: &App) -> Option<OverflowUnit> {
    let label = format!("Fleet: {}…", fleet_name(board, cx)?);
    let (owner, opener) = (board.me.clone(), board.me.clone());
    let entry = PopupEntry::new(move || {
        let opener = opener.clone();
        PopupMenuItem::new(label.clone())
            .icon(IconName::Ship)
            .on_click(move |_, window, cx| {
                _ = opener.update(cx, |board, cx| open(board, FLEET, window, cx));
            })
    });
    Some(OverflowUnit::inline(
        FLEET,
        OverflowUnit::UNMEASURED_WIDTH,
        move |_, cx| {
            owner
                .update(cx, |board, cx| fleet_button(board, false, cx))
                .ok()
                .flatten()
                .unwrap_or_else(|| div().into_any_element())
        },
        vec![entry],
    ))
}
